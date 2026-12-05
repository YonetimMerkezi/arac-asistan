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
/** @type {number} Mod 01 PID sorguları: sağlıklı adaptör ~100 ms'de yanıtlar; sessizse hızlı anlaşılsın. */
const PID_TIMEOUT_MS = 3000;
/** @type {number} ATZ, Mod 03/04/09: daha yavaş yanıtlayabilen komutlar. */
const SLOW_TIMEOUT_MS = 8000;
/** @type {number} İlk 0100: protokol arama ("SEARCHING...") 10-15 sn sürebilir. */
const SEARCH_TIMEOUT_MS = 20000;
/** @type {number} Bu kadar ARDIŞIK zaman aşımından sonra adaptör sessiz sayılıp bağlantı zorla yenilenir. */
const TIMEOUTS_BEFORE_RECONNECT = 4;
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Komut türüne göre uygun zaman aşımını seçer. */
function defaultTimeoutFor(command) {
  if (/^01[0-9A-F]{2}$/i.test(command)) return PID_TIMEOUT_MS;
  if (/^ATZ$/i.test(command) || /^0[349]/.test(command)) return SLOW_TIMEOUT_MS;
  return DEFAULT_TIMEOUT_MS;
}

/** Bekleyen TÜM komutları reddeder ve durumu sıfırlar (bağlantı kesilince / tıkanınca). */
function rejectAllPending(reason) {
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
  if (getState().status !== 'connected' || queue.length === 0) return;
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
  processing = false;
  inboundBuffer = ''; // yarım kalmış bayat veriyi at
  consecutiveTimeouts += 1;
  logWarn('elm327', `Zaman aşımı (${Date.now() - entry.sentAt}ms, yanıt gelmedi): ${entry.command} [ardışık: ${consecutiveTimeouts}]`);
  entry.reject(new Error(`Zaman aşımı: ${entry.command}`));

  if (consecutiveTimeouts >= TIMEOUTS_BEFORE_RECONNECT) {
    consecutiveTimeouts = 0;
    void forceReconnect(`${TIMEOUTS_BEFORE_RECONNECT} ardışık komut yanıtsız (adaptör sessiz)`);
  }
  processQueue();
}

/**
 * Mod 01 PID komutuna, BAŞKA bir PID'in (geç kalmış) yanıtı mı geldi? Zaman aşımına uğramış bir
 * komutun yanıtı sonradan gelirse sıradaki komuta yanlışlıkla atanmasın diye elenir.
 */
function isStaleDataResponse(command, cleaned) {
  const m = /^01([0-9A-F]{2})$/i.exec(command);
  if (!m) return false;
  const pid = m[1].toUpperCase();
  const tokens = cleaned.toUpperCase().split(/\s+/).filter((t) => /^[0-9A-F]{2}$/.test(t));
  const hasExpected = tokens.some((t, i) => t === '41' && tokens[i + 1] === pid);
  if (hasExpected) return false;
  return tokens.some((t, i) => t === '41' && tokens[i + 1] !== undefined);
}

/**
 * ELM327 yanıt metnini sınıflandırır.
 * @param {string} text
 * @returns {'ok'|'no-data'|'ecu-error'|'unknown-command'}
 */
export function classifyResponse(text) {
  const u = String(text).toUpperCase();
  if (/UNABLE TO CONNECT|BUS INIT|CAN ERROR|BUS ERROR|BUS BUSY|FB ERROR|DATA ERROR|LV RESET|BUFFER FULL|STOPPED/.test(u)) return 'ecu-error';
  if (/NO DATA/.test(u)) return 'no-data';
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
 * @returns {Promise<{adapterAlive: boolean}>}
 */
export async function runInitSequence() {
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
  // AT1 uyarlamalı zamanlama, SP0 otomatik protokol.
  for (const command of ['ATE0', 'ATL0', 'ATS1', 'ATH0', 'ATAT2', 'ATSP0']) {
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
        const extracted = extractDataBytes(response, '41', pidHex);
        if (extracted && extracted.length === 4) bytes = extracted;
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

let pairBatchOk = true;
let pairMisses = 0;

/**
 * İki PID'i TEK istekte okur ("01 0C 0D"): devir+hız yanıtı 7 byte, tek CAN karesine sığar. Adaptör/araç
 * desteklemiyorsa (3 ardışık eksik yanıt) kalıcı olarak kapanır ve çağıran tek tek okumaya döner.
 * @param {string} pidA
 * @param {string} pidB
 * @returns {Promise<{a: {name:string,unit:string,value:number}, b: {name:string,unit:string,value:number}}|null>}
 */
export async function queryPidPair(pidA, pidB) {
  const defA = PID_DEFINITIONS[pidA];
  const defB = PID_DEFINITIONS[pidB];
  if (!pairBatchOk || !defA || !defB) return null;
  const response = await sendCommand(`01${pidA}${pidB}`);
  if (classifyResponse(response) === 'ecu-error') { noteEcuError(); return null; }
  const tokens = String(response ?? '').toUpperCase().split(/\s+/).filter((t) => /^[0-9A-F]{2}$/.test(t));
  const ia = tokens.findIndex((t, i) => t === '41' && tokens[i + 1] === pidA);
  const ib = tokens.findIndex((t, i) => i >= (ia === -1 ? 0 : ia + 2 + defA.expectedBytes) && t === '41' && tokens[i + 1] === pidB);
  const bytesA = ia === -1 ? null : tokens.slice(ia + 2, ia + 2 + defA.expectedBytes).map((h) => parseInt(h, 16));
  const bytesB = ib === -1 ? null : tokens.slice(ib + 2, ib + 2 + defB.expectedBytes).map((h) => parseInt(h, 16));
  if (!bytesA || !bytesB || bytesA.length < defA.expectedBytes || bytesB.length < defB.expectedBytes) {
    pairMisses += 1;
    if (pairMisses >= 3) {
      pairBatchOk = false;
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
  // (okuma süresi kabaca yarıya iner). "?" dönen eski/klon adaptörlerde bir kez kapatılır.
  let response = await sendCommand(useResponseCount ? `01${pidHex}1` : `01${pidHex}`);
  if (useResponseCount && /\?/.test(response ?? '')) {
    useResponseCount = false;
    response = await sendCommand(`01${pidHex}`);
  }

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
 * Aracın VIN numarasını okur (Mod 09, PID 02).
 * @returns {Promise<string|null>}
 */
export async function readVin() {
  try {
    const response = await sendCommand('0902');
    const hexPairs = response
      .split(/\s+/)
      .filter((token) => /^[0-9A-Fa-f]{2}$/.test(token));

    // Yanıt "49 02 01 <VIN byte'ları...>" biçimindedir; ilk üç byte başlıktır.
    const vinBytes = hexPairs.slice(3).map((h) => parseInt(h, 16));
    const vin = vinBytes.map((b) => String.fromCharCode(b)).join('').trim();
    return vin.length >= 11 ? vin : null;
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
 * @returns {Promise<string[]>} ör. ["P0301", "P0420"]. Kod yoksa boş dizi.
 */
export async function readDtcCodes() {
  try {
    const response = await sendCommand('03');
    return parseDtcResponse(response, '43');
  } catch (error) {
    logWarn('elm327', 'Arıza kodları okunamadı', error);
    return [];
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
 * Mod 03/07 yanıtındaki ham hex byte çiftlerini standart DTC koduna
 * (ör. "P0301") çevirir. Her kod 2 byte (4 hex karakter) ile temsil edilir;
 * "0000" kod yokluğunu belirtir ve atlanır.
 * @param {string} response
 * @param {string} modeEcho - ör. "43" (Mod 03 yanıt eko'su).
 * @returns {string[]}
 */
function parseDtcResponse(response, modeEcho) {
  const tokens = response
    .toUpperCase()
    .split(/\s+/)
    .filter((t) => /^[0-9A-F]{2}$/.test(t));

  const startIndex = tokens.findIndex((t) => t === modeEcho);
  const dataBytes = startIndex === -1 ? tokens : tokens.slice(startIndex + 1);

  const codes = [];
  for (let i = 0; i + 1 < dataBytes.length; i += 2) {
    const firstByte = parseInt(dataBytes[i], 16);
    const secondByte = parseInt(dataBytes[i + 1], 16);
    if (firstByte === 0 && secondByte === 0) continue;

    const letters = ['P', 'C', 'B', 'U'];
    const letter = letters[(firstByte >> 6) & 0x03];
    const firstDigit = (firstByte >> 4) & 0x03;
    const secondDigit = (firstByte & 0x0F).toString(16).toUpperCase();
    const thirdDigit = ((secondByte >> 4) & 0x0F).toString(16).toUpperCase();
    const fourthDigit = (secondByte & 0x0F).toString(16).toUpperCase();

    codes.push(`${letter}${firstDigit}${secondDigit}${thirdDigit}${fourthDigit}`);
  }
  return codes;
}

/**
 * ELM327'nin ham hex yanıtından (ör. "41 0C 1A F8") veri byte'larını
 * ayıklar; mod ve PID eko'sunu doğrulayıp geri kalan byte'ları sayıya çevirir.
 * @param {string} response
 * @param {string} expectedModeEcho - ör. "41" (Mod 01 yanıt eko'su).
 * @param {string} expectedPid
 * @returns {number[]|null}
 */
function extractDataBytes(response, expectedModeEcho, expectedPid) {
  const tokens = response
    .toUpperCase()
    .split(/\s+/)
    .filter((t) => /^[0-9A-F]{2}$/.test(t));

  const modeIndex = tokens.findIndex(
    (t, i) => t === expectedModeEcho && tokens[i + 1] === expectedPid,
  );
  if (modeIndex === -1) return null;

  return tokens.slice(modeIndex + 2).map((h) => parseInt(h, 16));
}
