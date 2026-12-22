/**
 * elm327.js
 * ---------------------------------------------------------------------------
 * ELM327 komut motoru.
 *
 * bluetooth-manager.js'in sağladığı ham byte taşımacılığı üzerine, ELM327'ye
 * özgü istek/yanıt protokolünü (yarı çift yönlü, "\r>" ile sonlanan yanıtlar)
 * uygular: tek seferde bir komut, sıraya alınmış (queue) çalışma, zaman aşımı,
 * ve PID yanıtlarının pid-definitions.js formülleriyle çözülmesi.
 *
 * Bu dosya Bluetooth'un NASIL bağlandığını bilmez (bluetooth-manager.js'in
 * işi); yalnızca "bağlıyken hangi metni gönderip hangi metni beklerim" ile
 * ilgilenir (SOLID: Single Responsibility, Dependency Inversion).
 * ---------------------------------------------------------------------------
 */

import { onData, sendRaw, getState, onStateChange, forceReconnect } from '../bluetooth/bluetooth-manager.js';
import { setEcuStatus, getEcuStatus } from './ecu-connection-store.js';
import { PID_DEFINITIONS, decodeSupportedPidBitmask } from './pid-definitions.js';
import { logError, logInfo, logWarn } from '../core/logger.js';

/** @type {number} Varsayılan komut zaman aşımı (ms). Zaman aşımı komutun GÖNDERİLDİĞİ andan başlar. */
const DEFAULT_TIMEOUT_MS = 4000;
/** @type {number} Mod 01 PID sorguları: sağlıklı adaptör ~100-300 ms'de yanıtlar. Eskiden 3 sn beklenip gösterge o
 *  süre donuyordu; 1,5 sn'de vazgeçilip hat senkronlanır ve sıradaki değere geçilir. */
const PID_TIMEOUT_MS = 1500;
/** @type {number} ATZ, Mod 03/04/09: daha yavaş yanıtlayabilen komutlar. */
const SLOW_TIMEOUT_MS = 8000;
/** @type {number} İlk 0100: protokol arama ("SEARCHING...") 10-15 sn sürebilir. */
const SEARCH_TIMEOUT_MS = 20000;
/** @type {number} Bu kadar ARDIŞIK zaman aşımından sonra adaptör sessiz sayılıp bağlantı zorla yenilenir. */
const TIMEOUTS_BEFORE_RECONNECT = 5;
/** @type {number} Zaman aşımından sonra geç gelen yanıtın/istemin (">") beklendiği sessizlik süresi (ms). */
const RESYNC_QUIET_MS = 250;
/** @type {number} Sessizlikten sonra tek "\r" ile istem (">") istenip beklenen azami süre (ms). */
const RESYNC_PROMPT_WAIT_MS = 700;
/** @type {number} Bu kadar ardışık "araç yanıt vermiyor" (UNABLE TO CONNECT vb.) sonrası ECU "kesildi" sayılır. */
const ECU_ERRORS_BEFORE_FAILED = 3;

/** ELM327 yanıt sonlandırıcı karakteri (komut istemi). */
const PROMPT_CHAR = '>';

/**
 * @typedef {Object} QueuedCommand
 * @property {string} command
 * @property {number} timeoutMs
 * @property {(response: string) => void} resolve
 * @property {(error: Error) => void} reject
 * @property {ReturnType<typeof setTimeout>|null} timeoutHandle - Komut GÖNDERİLİNCE başlar (kuyrukta beklerken sayılmaz).
 * @property {number} enqueuedAt
 * @property {number|null} sentAt - Telden gönderildiği an; null ise henüz gönderilmedi.
 */

/** @type {QueuedCommand[]} */
const queue = [];

/** @type {boolean} Şu anda yanıtı beklenen (gönderilmiş) bir komut var mı. */
let processing = false;

/** @type {string} Henüz ">" ile tamamlanmamış, biriken ham veri. */
let inboundBuffer = '';

/** @type {(() => void)|null} */
let unsubscribeData = null;

/** @type {number} Ardışık zaman aşımı sayacı (başarılı yanıtla sıfırlanır). */
let consecutiveTimeouts = 0;

/** @type {number} Ardışık ECU hata yanıtı sayacı. */
let consecutiveEcuErrors = 0;

/**
 * Zaman aşımı sonrası hat senkronu. Yanıtı gecikmiş bir komutun ardından hemen yeni komut göndermek, adaptörün
 * yarım işini "STOPPED" ile kesip yeni komutun karakterlerini bozuyordu; yanıtlar bir komut kayıyor, gösterge
 * değerleri kesik kesik geliyordu. Senkron sırasında gelen her şey atılır; adaptör istem (">") verince ya da
 * sessiz kalıp tek "\r"a da yanıt vermeyince kuyruk kaldığı yerden devam eder.
 * @type {{active: boolean, quietTimer: ReturnType<typeof setTimeout>|null, promptTimer: ReturnType<typeof setTimeout>|null}}
 */
const resync = { active: false, quietTimer: null, promptTimer: null };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clearResyncTimers() {
  if (resync.quietTimer) clearTimeout(resync.quietTimer);
  if (resync.promptTimer) clearTimeout(resync.promptTimer);
  resync.quietTimer = null;
  resync.promptTimer = null;
}

/** Senkronu bitirir: arabelleği temizler ve kuyruğu yeniden çalıştırır. */
function finishResync() {
  if (!resync.active) return;
  clearResyncTimers();
  resync.active = false;
  inboundBuffer = '';
  processing = false;
  processQueue();
}

/** Sessizlik süresi dolunca: istem hâlâ gelmediyse tek "\r" gönderip istemi bekler (gelmezse yine devam). */
function armResyncQuietTimer() {
  if (resync.quietTimer) clearTimeout(resync.quietTimer);
  resync.quietTimer = setTimeout(() => {
    resync.quietTimer = null;
    if (!resync.active || resync.promptTimer) return;
    sendRaw('\r').catch(() => {});
    resync.promptTimer = setTimeout(finishResync, RESYNC_PROMPT_WAIT_MS);
  }, RESYNC_QUIET_MS);
}

function startResync() {
  clearResyncTimers();
  resync.active = true;
  processing = true; // senkron bitene kadar yeni komut gönderilmez
  inboundBuffer = '';
  armResyncQuietTimer();
}

/** Komut türüne göre uygun zaman aşımını seçer. */
function defaultTimeoutFor(command) {
  // Mod 01 veri komutları (yanıt sayılı "010C1" ve çoklu "010C0D1" dahil; eskiden bunlar 4 sn bekliyordu).
  // İlk keşif sorgusu (0100) çağıran tarafından uzun zaman aşımıyla gönderilir.
  if (expectedPidsOf(command)) return PID_TIMEOUT_MS;
  if (/^ATZ$/i.test(command) || /^0[3479]/.test(command)) return SLOW_TIMEOUT_MS;
  return DEFAULT_TIMEOUT_MS;
}

/** Bekleyen TÜM komutları reddeder ve durumu sıfırlar (bağlantı kesilince / tıkanınca). */
function rejectAllPending(reason) {
  clearResyncTimers();
  resync.active = false;
  inboundBuffer = '';
  processing = false;
  while (queue.length > 0) {
    const cmd = queue.shift();
    if (cmd.timeoutHandle) clearTimeout(cmd.timeoutHandle);
    cmd.reject(new Error(reason));
  }
}

// Bluetooth bağlantısı kesilince bekleyen komutlar sonsuza dek asılı kalmasın; yeniden
// bağlanınca temiz bir arabellekle başlansın.
onStateChange((btState) => {
  if (btState.status === 'connected') {
    inboundBuffer = '';
    consecutiveTimeouts = 0;
    consecutiveEcuErrors = 0;
  } else {
    rejectAllPending('Bağlantı kesildi, komut tamamlanamadı');
  }
});

// Emniyet bekçisi: normalde gerekmez (zaman aşımı gönderimle başlar) ama bilinmeyen bir
// sebeple kuyruk tıkanırsa kendiliğinden toparlanır.
setInterval(() => {
  if (getState().status !== 'connected' || queue.length === 0 || resync.active) return;
  const head = queue[0];
  if (head.sentAt === null) {
    if (!processing) processQueue(); // gönderilmeyi bekleyen ama kimsenin tetiklemediği komut
    return;
  }
  const waited = Date.now() - head.sentAt;
  if (waited > head.timeoutMs + 8000) {
    logWarn('elm327', `Bekçi: ${head.command} ${waited}ms'dir yanıtsız, kuyruk sıfırlanıyor (derinlik: ${queue.length})`);
    rejectAllPending('Bekçi: uzun süre yanıt alınamadı, kuyruk sıfırlandı');
  }
}, 5000);

/**
 * Motoru başlatır: bluetooth-manager'dan gelen ham veriyi dinlemeye başlar.
 * connectToDevice() başarılı olduktan SONRA çağrılmalıdır.
 */
export function attachElm327Transport() {
  if (unsubscribeData) return; // zaten bağlı
  unsubscribeData = onData(handleIncomingChunk);
}

/**
 * Dinleyiciyi kaldırır (bağlantı kesildiğinde çağrılır - bellek sızıntısı önleme).
 */
export function detachElm327Transport() {
  unsubscribeData?.();
  unsubscribeData = null;
  rejectAllPending('Bağlantı kesildi, komut tamamlanamadı');
}

/**
 * Tek bir komutu sıraya ekler ve yanıtı (prompt hariç, temizlenmiş metin)
 * bir Promise olarak döndürür. ELM327 yarı çift yönlü olduğu için komutlar
 * sırayla gönderilir; zaman aşımı komut GÖNDERİLDİĞİNDE başlar (kuyrukta
 * beklemek komutu zaman aşımına uğratmaz).
 * @param {string} command - "\r" OLMADAN, ör. "ATZ" veya "010C".
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<string>}
 */
export function sendCommand(command, options = {}) {
  return new Promise((resolve, reject) => {
    queue.push({
      command,
      timeoutMs: options.timeoutMs ?? defaultTimeoutFor(command),
      resolve,
      reject,
      timeoutHandle: null,
      enqueuedAt: Date.now(),
      sentAt: null,
    });
    processQueue();
  });
}

/** Sıradaki komutu (varsa ve şu an başka komut beklenmiyorsa) gönderir. */
function processQueue() {
  if (processing || queue.length === 0) return;
  if (getState().status !== 'connected') return;

  processing = true;
  const next = queue[0];
  next.sentAt = Date.now();
  next.timeoutHandle = setTimeout(() => onCommandTimeout(next), next.timeoutMs);

  const waitedMs = next.sentAt - next.enqueuedAt;
  if (waitedMs > 1500) {
    logInfo('elm327', `Gönderiliyor: ${next.command} (kuyrukta ${waitedMs}ms bekledi, derinlik: ${queue.length})`);
  }

  sendRaw(`${next.command}\r`).catch((error) => {
    if (queue[0] !== next) return; // bu arada zaman aşımı/sıfırlama işledi
    logError('elm327', `Komut gönderilemedi: ${next.command}`, error);
    // Native hat yok ama JS "bağlı" sanıyor: durumu düzelt ve hattı hemen yeniden kur.
    if (/Aktif baglanti yok/i.test(String(error?.message ?? error))) {
      void forceReconnect('native hat kopuk (Aktif baglanti yok)');
    }
    queue.shift();
    clearTimeout(next.timeoutHandle);
    processing = false;
    next.reject(error);
    processQueue();
  });
}

/** Gönderilmiş bir komutun süresi dolduğunda çalışır. */
function onCommandTimeout(entry) {
  if (queue[0] !== entry) return; // yanıt zaten geldi / kuyruk sıfırlandı
  queue.shift();
  consecutiveTimeouts += 1;
  logWarn('elm327', `Zaman aşımı (${Date.now() - entry.sentAt}ms, yanıt gelmedi): ${entry.command} [ardışık: ${consecutiveTimeouts}]`);
  entry.reject(new Error(`Zaman aşımı: ${entry.command}`));

  if (consecutiveTimeouts >= TIMEOUTS_BEFORE_RECONNECT) {
    consecutiveTimeouts = 0;
    processing = false;
    inboundBuffer = '';
    void forceReconnect(`${TIMEOUTS_BEFORE_RECONNECT} ardışık komut yanıtsız (adaptör sessiz)`);
    processQueue();
    return;
  }
  // Geç gelecek yanıt sıradaki komuta atanmasın: önce hat senkronlanır, kuyruk sonra devam eder.
  startResync();
}

/**
 * Mod 01 komutunun beklediği PID'ler. Komut sonunda yanıt sayısı olabilir ("010C1"), tek istekte iki PID
 * olabilir ("010C0D", "010C0D1"): tek haneli son ek atılır, kalan iki haneli gruplar PID'dir.
 * @param {string} command
 * @returns {string[]|null} Mod 01 değilse null.
 */
export function expectedPidsOf(command) {
  const m = /^01((?:[0-9A-F]{2})+)[0-9A-F]?$/i.exec(command);
  if (!m) return null;
  return m[1].toUpperCase().match(/.{2}/g);
}

/**
 * Mod 01 PID komutuna, BAŞKA bir PID'in (geç kalmış) yanıtı mı geldi? Zaman aşımına uğramış bir
 * komutun yanıtı sonradan gelirse sıradaki komuta yanlışlıkla atanmasın diye elenir.
 * DÜZELTME: Hızlı mod komutları sonda yanıt sayısı taşıdığı için ("010C1") eski kalıp onları hiç tanımıyor,
 * bayat yanıtlar yanlış komuta atanıp değerler kayıyordu.
 */
export function isStaleDataResponse(command, cleaned) {
  const pids = expectedPidsOf(command);
  if (!pids) return false;
  const tokens = cleaned.toUpperCase().split(/\s+/).filter((t) => /^[0-9A-F]{2}$/.test(t));
  const hasExpected = tokens.some((t, i) => t === '41' && pids.includes(tokens[i + 1]));
  if (hasExpected) return false;
  return tokens.some((t, i) => t === '41' && tokens[i + 1] !== undefined);
}

/**
 * ELM327 yanıt metnini sınıflandırır. "STOPPED" (adaptör yeni karakterle kesildi) ve "BUFFER FULL" araç arızası
 * değil, geçici hat durumudur: ECU "yanıt vermiyor" sayılıp gösterge durumunu bozmaz.
 * @param {string} text
 * @returns {'ok'|'no-data'|'ecu-error'|'unknown-command'}
 */
export function classifyResponse(text) {
  const u = String(text).toUpperCase();
  if (/UNABLE TO CONNECT|BUS INIT|CAN ERROR|BUS ERROR|BUS BUSY|FB ERROR|DATA ERROR|LV RESET/.test(u)) return 'ecu-error';
  if (/NO DATA|STOPPED|BUFFER FULL/.test(u)) return 'no-data';
  if (/(^|\n)\?(\n|$)/.test(u)) return 'unknown-command';
  return 'ok';
}

/** Araç iletişimi sağlıklı: ardışık hata sayacını sıfırla; "kesildi"ydi, geri döndür. */
function noteEcuOk() {
  consecutiveEcuErrors = 0;
  if (getEcuStatus().status === 'failed') setEcuStatus('connected');
}

/** Araç yanıt vermiyor (kontak kapalı, ECU uykuda, hat hatası): yeterince tekrarlarsa durumu bildir. */
function noteEcuError() {
  consecutiveEcuErrors += 1;
  if (consecutiveEcuErrors >= ECU_ERRORS_BEFORE_FAILED && getEcuStatus().status === 'connected') {
    setEcuStatus('failed', 'Araç yanıt vermiyor - kontağı açın');
  }
}

/**
 * Bluetooth katmanından gelen ham metin parçalarını biriktirir; ">" prompt
 * karakteri görüldüğünde yanıtın tamamlandığını varsayar ve sıradaki komutu
 * çözer. Bir veri olayında birden fazla tamamlanmış yanıt gelebilir; hepsi
 * tek seferde işlenir (kuyruk kayması önlenir).
 * @param {string} chunk
 */
function handleIncomingChunk(chunk) {
  if (resync.active) {
    // Senkron: gelen her şey (geç yanıt, "STOPPED") atılır; istem görülünce adaptör boşta demektir.
    if (chunk.includes(PROMPT_CHAR)) finishResync();
    else if (!resync.promptTimer) armResyncQuietTimer(); // veri akıyor: sessizlik süresini yeniden başlat
    return;
  }
  inboundBuffer += chunk;

  while (inboundBuffer.includes(PROMPT_CHAR)) {
    const promptIndex = inboundBuffer.indexOf(PROMPT_CHAR);
    const rawResponse = inboundBuffer.slice(0, promptIndex);
    inboundBuffer = inboundBuffer.slice(promptIndex + 1);

    const current = queue[0];
    // Sahipsiz veri (gönderilmemiş komuta ya da hiç komut yokken gelen) - yok say.
    if (!current || current.sentAt === null) continue;

    const cleaned = rawResponse.replace(/\r/g, '\n').trim();

    // Zaman aşımına uğramış önceki bir komutun geç gelen yanıtı: bu komutun yanıtı DEĞİL, at ve beklemeye devam et.
    if (isStaleDataResponse(current.command, cleaned)) {
      logInfo('elm327', `Geç gelen bayat yanıt atıldı (${current.command} beklenirken): "${cleaned.slice(0, 30)}"`);
      continue;
    }

    queue.shift();
    processing = false;
    clearTimeout(current.timeoutHandle);
    consecutiveTimeouts = 0;

    const roundTripMs = Date.now() - current.sentAt;
    if (roundTripMs > 1000) {
      logInfo('elm327', `Yanıt geldi (${roundTripMs}ms sürdü): ${current.command} -> "${cleaned.slice(0, 40)}"`);
    }

    current.resolve(cleaned);
  }

  processQueue();
}

/**
 * ELM327 başlatma dizisini çalıştırır: sıfırlama (yanıtı doğrulanır, 3 deneme), eko/satır/boşluk/
 * başlık ayarları, uyarlamalı zamanlama ve otomatik protokol seçimi.
 * @param {{protocol?: string|null}} [options] - Önceki bağlantıda bulunan protokol numarası (ör. "6"). Verilirse
 *   protokol araması ("SEARCHING...", 5-15 sn) atlanır; yeniden bağlanınca veri çok daha çabuk gelir.
 * @returns {Promise<{adapterAlive: boolean}>}
 */
export async function runInitSequence({ protocol = null } = {}) {
  let adapterAlive = false;
  for (let attempt = 1; attempt <= 3 && !adapterAlive; attempt += 1) {
    try {
      const reply = await sendCommand('ATZ');
      adapterAlive = /ELM|OK|\d\.\d/i.test(reply);
      if (!adapterAlive) logWarn('elm327', `ATZ beklenmeyen yanıt verdi (deneme ${attempt}/3): "${reply.slice(0, 30)}"`);
    } catch (error) {
      logWarn('elm327', `ATZ yanıt vermedi (deneme ${attempt}/3)`, error);
    }
    if (!adapterAlive) await sleep(700);
  }
  if (!adapterAlive) logWarn('elm327', 'Adaptör ATZ ile doğrulanamadı; yine de devam ediliyor');

  // E0 eko kapalı, L0 satır sonu yok, S1 boşluklu hex (ayrıştırma buna dayanır), H0 başlık yok,
  // AT2 uyarlamalı zamanlama, SP otomatik protokol. Bilinen protokol varsa "ATSPA<n>": önce o denenir,
  // tutmazsa (başka araç) adaptör kendisi aramaya döner.
  const sp = /^[1-9A-C]$/i.test(String(protocol ?? '')) ? `ATSPA${String(protocol).toUpperCase()}` : 'ATSP0';
  for (const command of ['ATE0', 'ATL0', 'ATS1', 'ATH0', 'ATAT2', sp]) {
    try {
      await sendCommand(command);
    } catch (error) {
      logWarn('elm327', `Başlatma komutu yanıt vermedi: ${command}`, error);
      // Tek bir AT komutunun zaman aşımı tüm başlatmayı iptal etmemeli.
    }
  }
  logInfo('elm327', 'ELM327 başlatma dizisi tamamlandı', { adapterAlive });
  return { adapterAlive };
}

/**
 * 00, 20, 40 PID gruplarını sorgulayarak aracın desteklediği tüm PID'lerin
 * listesini çıkarır. İlk sorgu protokol aramasını da tetiklediğinden uzun
 * zaman aşımıyla ve (ECU hazır değilse) yeniden denenerek yapılır.
 * @returns {Promise<string[]>} Desteklenen PID kodları (hex).
 */
export async function discoverSupportedPids() {
  const groups = [0x00, 0x20, 0x40];
  const supported = [];

  for (const [index, groupStart] of groups.entries()) {
    const pidHex = groupStart.toString(16).toUpperCase().padStart(2, '0');
    const isFirst = index === 0;
    const attempts = isFirst ? 3 : 1;
    let bytes = null;
    let lastError = null;

    for (let attempt = 1; attempt <= attempts && !bytes; attempt += 1) {
      try {
        const response = await sendCommand(`01${pidHex}`, isFirst ? { timeoutMs: SEARCH_TIMEOUT_MS } : {});
        // Birden fazla beyin (motor, şanzıman...) ayrı satırlarda yanıtlayabilir: destek listeleri birleştirilir.
        const masks = responseMessages(response)
          .filter((m) => m[0] === 0x41 && m[1] === groupStart && m.length >= 6)
          .map((m) => m.slice(2, 6));
        if (masks.length) bytes = masks.reduce((all, m) => all.map((b, i) => b | m[i]));
        else if (attempt < attempts) await sleep(1500); // ECU henüz hazır değil (SEARCHING / UNABLE TO CONNECT)
      } catch (error) {
        lastError = error;
        if (attempt < attempts) await sleep(1500);
      }
    }

    if (bytes) {
      supported.push(...decodeSupportedPidBitmask(bytes, groupStart));
    } else {
      if (lastError) logWarn('elm327', `PID grup keşfi başarısız: ${pidHex}`, lastError);
      break; // Araç bu grubu desteklemiyorsa sonrakiler de desteklemez.
    }
  }

  logInfo('elm327', `${supported.length} PID destekleniyor`, { supported });
  return supported;
}

/**
 * Tek bir Mod 01 PID'i sorgular ve pid-definitions.js'teki formülle çözer.
 * @param {string} pidHex - İki haneli hex PID kodu, ör. "0C".
 * @returns {Promise<{name: string, unit: string, value: number}|null>}
 */
/** @type {boolean} PID komutlarına yanıt sayısı eklensin mi (hızlı mod). */
let useResponseCount = true;
/** Yanıt sayılı komuta art arda "?" sayısı: tek bir bozuk yanıt hızlı modu kalıcı kapatmasın. */
let responseCountRejects = 0;

let pairBatchOk = true;
let pairMisses = 0;
/** Aksama geçici olabilir (uygulama arka plana geçerken yanıtlar kaçar): çoklu istek bu süre (ms) sonra yeniden denenir. */
const PAIR_RETRY_MS = 60000;
let pairOffAt = 0;

/**
 * Yanıt sayılı (hızlı) komutu gönderir; adaptör "?" ile reddederse sayısız biçimde tekrarlar. Art arda iki
 * retten sonra hızlı mod kapatılır (eski/klon adaptör).
 * @param {string} base - ör. "010C" ya da "010C0D".
 * @returns {Promise<string>}
 */
async function sendDataCommand(base) {
  if (!useResponseCount) return sendCommand(base);
  const response = await sendCommand(`${base}1`);
  if (!/(^|\s)\?(\s|$)/.test(response ?? '')) {
    responseCountRejects = 0;
    return response;
  }
  responseCountRejects += 1;
  if (responseCountRejects >= 2) {
    useResponseCount = false;
    logWarn('elm327', 'Adaptör yanıt sayılı komutu desteklemiyor; hızlı mod kapatıldı');
  }
  return sendCommand(base);
}

/** Araç bağlantısı yenilenince adaptöre bağlı öğrenilmiş ayarlar sıfırlanır (başka adaptör takılmış olabilir). */
export function resetAdapterCapabilities() {
  useResponseCount = true;
  responseCountRejects = 0;
  pairBatchOk = true;
  pairMisses = 0;
}

/**
 * Çoklu PID yanıtını çözer. CAN araçta ECU iki PID'i TEK mesajda döner: "41 0C 1A F8 0D 3C" (başlık bir kez,
 * ardından PID + veri baytları). Birden çok ECU yanıt verirse her mesaj kendi "41"iyle başlar. Eski ayrıştırıcı
 * her PID için ayrı "41" aradığından tek mesajlı yanıtı hiç tanımıyor, çoklu okuma 3 denemede kalıcı kapanıyordu.
 * @param {string} response
 * @returns {Record<string, number[]>} PID -> veri baytları (ilk görülen)
 */
export function parseMultiPidResponse(response) {
  const tokens = String(response ?? '').toUpperCase().split(/\s+/).filter((t) => /^[0-9A-F]{2}$/.test(t));
  const out = {};
  for (let h = 0; h < tokens.length; h += 1) {
    if (tokens[h] !== '41') continue;
    let p = h + 1;
    while (p < tokens.length) {
      const pid = tokens[p];
      const def = PID_DEFINITIONS[pid];
      if (!def) break;
      const bytes = tokens.slice(p + 1, p + 1 + def.expectedBytes);
      if (bytes.length < def.expectedBytes) break;
      if (!(pid in out)) out[pid] = bytes.map((x) => parseInt(x, 16));
      p += 1 + def.expectedBytes;
    }
  }
  return out;
}

/**
 * İki PID'i TEK istekte okur ("01 0C 0D"): devir+hız yanıtı 7 byte, tek CAN karesine sığar. Adaptör/araç
 * desteklemiyorsa (3 ardışık eksik yanıt) bir süre kapanır ve çağıran tek tek okumaya döner.
 * @param {string} pidA
 * @param {string} pidB
 * @returns {Promise<{a: {name:string,unit:string,value:number}, b: {name:string,unit:string,value:number}}|null>}
 */
export async function queryPidPair(pidA, pidB) {
  const defA = PID_DEFINITIONS[pidA];
  const defB = PID_DEFINITIONS[pidB];
  if (!pairBatchOk && Date.now() - pairOffAt > PAIR_RETRY_MS) { pairBatchOk = true; pairMisses = 2; } // tek deneme hakkı
  if (!pairBatchOk || !defA || !defB) return null;
  // İki PID'in yanıtı tek CAN karesine sığar: yanıt sayısı ("1") ile adaptör ilk karede döner, kendi zaman aşımını beklemez.
  const response = await sendDataCommand(`01${pidA}${pidB}`);
  if (classifyResponse(response) === 'ecu-error') { noteEcuError(); return null; }
  const parsed = parseMultiPidResponse(response);
  const bytesA = parsed[pidA] ?? null;
  const bytesB = parsed[pidB] ?? null;
  if (!bytesA || !bytesB) {
    pairMisses += 1;
    if (pairMisses >= 3) {
      pairBatchOk = false;
      pairOffAt = Date.now();
      logWarn('elm327', 'Çoklu PID isteği desteklenmiyor; tek tek okunacak');
    }
    return null;
  }
  pairMisses = 0;
  noteEcuOk();
  return {
    a: { name: defA.name, unit: defA.unit, value: defA.decode(bytesA) },
    b: { name: defB.name, unit: defB.unit, value: defB.decode(bytesB) },
  };
}

export async function queryPid(pidHex) {
  const definition = PID_DEFINITIONS[pidHex];
  if (!definition) {
    logWarn('elm327', `Tanımsız PID sorgulandı: ${pidHex}`);
    return null;
  }

  // Komutun sonuna beklenen yanıt sayısı ("1") eklenir: ELM327, zaman aşımını beklemeden ilk yanıtta döner
  // (okuma süresi kabaca yarıya iner). "?" dönen eski/klon adaptörlerde kapatılır.
  const response = await sendDataCommand(`01${pidHex}`);

  if (classifyResponse(response) === 'ecu-error') {
    noteEcuError();
    return null;
  }

  const bytes = extractDataBytes(response, '41', pidHex);
  if (!bytes || bytes.length < definition.expectedBytes) {
    return null; // NO DATA (araç bu PID'i desteklemiyor) ya da bozuk yanıt - hat sağlam, sayaç etkilenmez
  }

  noteEcuOk();
  return {
    name: definition.name,
    unit: definition.unit,
    value: definition.decode(bytes),
  };
}

/**
 * Adaptörün araçla konuştuğu protokol numarasını okur (ATDPN, ör. "A6" -> "6"). Sonraki bağlantıda
 * runInitSequence({protocol}) ile protokol araması atlanır.
 * @returns {Promise<string|null>}
 */
export async function readProtocolNumber() {
  try {
    const reply = String(await sendCommand('ATDPN')).toUpperCase().replace(/[^0-9A-C]/g, '');
    const num = reply.replace(/^A/, '').slice(-1);
    return /^[1-9A-C]$/.test(num) ? num : null;
  } catch (error) {
    logWarn('elm327', 'Protokol numarası okunamadı', error);
    return null;
  }
}

/**
 * Aracın VIN numarasını okur (Mod 09, PID 02).
 * @returns {Promise<string|null>}
 */
export async function readVin() {
  try {
    return parseVinResponse(await sendCommand('0902'));
  } catch (error) {
    logWarn('elm327', 'VIN okunamadı', error);
    return null;
  }
}

/**
 * Yakıt tipini okur (Mod 01, PID 51) ve Türkçe açıklamaya çevirir.
 * @returns {Promise<string|null>}
 */
export async function readFuelType() {
  /** @type {Record<number, string>} SAE J1979 yakıt tipi kodları. */
  const FUEL_TYPES = {
    1: 'Benzin', 2: 'Metanol', 3: 'Etanol', 4: 'Dizel', 5: 'LPG',
    6: 'CNG', 7: 'Propan', 8: 'Elektrik', 9: 'Bi-yakıt (Benzin)',
    10: 'Bi-yakıt (Metanol)', 11: 'Bi-yakıt (Etanol)', 12: 'Bi-yakıt (LPG)',
    13: 'Bi-yakıt (CNG)', 14: 'Bi-yakıt (Propan)', 15: 'Bi-yakıt (Elektrik)',
    16: 'Hibrit (Benzin)', 17: 'Hibrit (Etanol)', 18: 'Hibrit (Dizel)',
  };

  try {
    const response = await sendCommand('0151');
    const bytes = extractDataBytes(response, '41', '51');
    if (!bytes || bytes.length < 1) return null;
    return FUEL_TYPES[bytes[0]] ?? 'Bilinmiyor';
  } catch (error) {
    logWarn('elm327', 'Yakıt tipi okunamadı', error);
    return null;
  }
}

/**
 * Aracın hafızasındaki arıza kodlarını (DTC) okur (Mod 03).
 * @returns {Promise<string[]|null>} ör. ["P0301", "P0420"]. Kod yoksa boş dizi; araç yanıt vermediyse null
 *   ("okunamadı" ile "arıza yok" karışmasın).
 */
export const readDtcCodes = () => readCodes('03', '43');

/**
 * Bekleyen kodlar (Mod 07): arıza lambası yanmadan önce kaydedilen, henüz doğrulanmamış arızalar.
 * @returns {Promise<string[]|null>}
 */
export const readPendingDtcCodes = () => readCodes('07', '47');

async function readCodes(command, echo) {
  try {
    const response = await sendCommand(command);
    const kind = classifyResponse(response);
    if (kind === 'ecu-error' || kind === 'unknown-command') return null;
    return parseDtcResponse(response, echo);
  } catch (error) {
    logWarn('elm327', `Arıza kodları okunamadı (${command})`, error);
    return null;
  }
}

/**
 * Aracın hafızasındaki arıza kodlarını siler (Mod 04). GERİ ALINAMAZ - arıza
 * lambasını söndürür ama altta yatan sorunu ÇÖZMEZ, yalnızca kaydı temizler.
 * @returns {Promise<boolean>} Komutun onaylanıp onaylanmadığı.
 */
export async function clearDtcCodes() {
  try {
    const response = await sendCommand('04');
    return response.toUpperCase().includes('44');
  } catch (error) {
    logWarn('elm327', 'Arıza kodları silinemedi', error);
    return false;
  }
}

/**
 * ELM327 yanıtını mesajlara ayırır (başlıklar kapalı, ATH0). Her satır ayrı bir mesajdır; CAN'de uzun yanıtlar
 * önce uzunluk ("014"), sonra numaralı satırlarla ("0: 49 02 01 ...", "1: ...") gelir: bunlar birleştirilir ve
 * dolgu baytları uzunluğa göre atılır.
 * @param {string} response
 * @returns {number[][]}
 */
export function responseMessages(response) {
  const messages = [];
  let multi = null;
  const flush = () => {
    if (multi?.bytes.length) messages.push(multi.length ? multi.bytes.slice(0, multi.length) : multi.bytes);
    multi = null;
  };
  const toBytes = (text) => (text.match(/\b[0-9A-F]{2}\b/g) ?? []).map((h) => parseInt(h, 16));

  for (const raw of String(response).toUpperCase().split(/[\r\n]+/)) {
    // "SEARCHING...41 00 ..." / "BUS INIT: OK 41 ..." biçiminde durum yazısı veriyle aynı satırda gelebilir.
    const line = raw.replace(/\0/g, '').replace(/^.*(?:\.\.\.|\bOK\b)/, '').trim();
    if (!line) continue;
    if (/^[0-9A-F]{3}$/.test(line)) {
      flush();
      multi = { length: parseInt(line, 16), bytes: [] };
      continue;
    }
    const part = /^([0-9A-F]):\s*(.*)$/.exec(line);
    if (part) {
      if (!multi) multi = { length: 0, bytes: [] };
      multi.bytes.push(...toBytes(part[2]));
      continue;
    }
    if (!/^[0-9A-F]{2}(\s+[0-9A-F]{2})*$/.test(line)) continue; // "SEARCHING...", "NO DATA" vb.
    flush();
    messages.push(toBytes(line));
  }
  flush();
  return messages;
}

/**
 * Mod 03/07 yanıtını standart arıza kodlarına (ör. "P0301") çevirir. Her kod 2 bayttır; "00 00" boş yerdir.
 * CAN araçlarda "43"ten sonraki bayt KOD SAYISIDIR, eski protokollerde yoktur (orada her satır tam 3 kodluk
 * 6 bayttır): kalan bayt sayısı tekse ilk bayt sayıdır ve atlanır.
 * @param {string} response
 * @param {string} modeEcho - ör. "43" (Mod 03 yanıt eko'su).
 * @returns {string[]}
 */
export function parseDtcResponse(response, modeEcho) {
  const mode = parseInt(modeEcho, 16);
  const codes = new Set();
  for (const message of responseMessages(response)) {
    if (message[0] !== mode) continue;
    let data = message.slice(1);
    if (data.length % 2 === 1) data = data.slice(1, 1 + data[0] * 2);
    for (let i = 0; i + 1 < data.length; i += 2) {
      const [a, b] = [data[i], data[i + 1]];
      if (a === 0 && b === 0) continue;
      const digits = (((a & 0x3F) << 8) | b).toString(16).toUpperCase().padStart(4, '0');
      codes.add(`${'PCBU'[a >> 6]}${digits}`);
    }
  }
  return [...codes];
}

/**
 * Mod 09 PID 02 yanıtından şasi numarasını (17 karakter) çıkarır. CAN'de tek (birleşik) mesaj, eski protokollerde
 * her biri "49 02 <sıra>" ile başlayan 5 satır gelir.
 * @param {string} response
 * @returns {string|null}
 */
export function parseVinResponse(response) {
  const text = responseMessages(response)
    .filter((m) => m[0] === 0x49 && m[1] === 0x02)
    .flatMap((m) => m.slice(3))
    .map((b) => String.fromCharCode(b))
    .join('')
    .replace(/[^A-Z0-9]/g, '');
  return text.length >= 17 ? text.slice(-17) : null;
}

/**
 * Yanıttan istenen mod ve PID'in veri baytlarını döndürür (birden fazla beyin yanıtlarsa ilki).
 * @param {string} response
 * @param {string} expectedModeEcho - ör. "41" (Mod 01 yanıt eko'su).
 * @param {string} expectedPid
 * @returns {number[]|null}
 */
function extractDataBytes(response, expectedModeEcho, expectedPid) {
  const mode = parseInt(expectedModeEcho, 16);
  const pid = parseInt(expectedPid, 16);
  const message = responseMessages(response).find((m) => m[0] === mode && m[1] === pid);
  return message ? message.slice(2) : null;
}
