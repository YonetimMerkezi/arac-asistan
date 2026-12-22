/**
 * stt.js
 * ---------------------------------------------------------------------------
 * Sesli komut tanıma (Speech-to-Text) sarmalayıcısı.
 *
 * İki kullanım:
 *  - Mikrofon düğmesi (varsayılan): dokununca bir cümle dinlenir, uyandırma kelimesi gerekmez.
 *  - Sürekli dinleme (Ayarlar, varsayılan kapalı): araca bağlıyken cümle cümle yeniden dinler.
 *
 * Android tanıma motoru HER dinleme başında ve sonunda kendi uyarı sesini çalar; bu ses uygulamadan kapatılamaz.
 * Sürekli dinleme bu yüzden birkaç saniyede bir bildirim sesi demektir ve kendiliğinden açılmaz.
 * ---------------------------------------------------------------------------
 */

import { SpeechRecognition } from '@capacitor-community/speech-recognition';
import { Preferences } from '@capacitor/preferences';
import { logError, logInfo, logWarn } from '../core/logger.js';

/** @type {string} Tanıma dili. */
const LANGUAGE = 'tr-TR';

/** @type {number} Bir sonuç alındıktan sonra yeniden dinlemeye başlamadan önceki bekleme (ms). */
const RESTART_DELAY_MS = 400;

const CONTINUOUS_KEY = 'sda_continuous_listening';
/** Motor hiç yanıt vermezse mikrofon bu süre sonunda bırakılır (ms). */
const MAX_LISTEN_MS = 20000;

/** @type {boolean} Kullanıcı tercihi: araca bağlıyken sürekli dinle. */
let continuous = false;
/** @type {boolean} Araç oturumu sürüyor mu. */
let sessionActive = false;
/** @type {boolean} Mikrofon düğmesine basıldı, cümle bekleniyor. */
let asked = false;

/** @type {Set<(asked: boolean) => void>} */
const listeningListeners = new Set();

/** @type {Set<(transcript: string, asked: boolean) => void>} */
const transcriptListeners = new Set();

/** @type {boolean} Kullanıcının "dinleme modu"nu açık tutup tutmadığı. */
let listeningModeActive = false;

/** @type {boolean} Şu an fiilen bir tanıma isteği bekleniyor mu (native tarafta). */
let recognitionInFlight = false;

/**
 * @type {boolean} TTS konuşurken TRUE olur - bu sırada dinleme durdurulur.
 *
 * DÜZELTME (kritik hata - geri besleme döngüsü): Önceden tts.js ile stt.js
 * arasında HİÇBİR koordinasyon yoktu - uygulama sesli cevap SÖYLERKEN
 * mikrofon AYNI ANDA dinlemeye devam ediyordu. Telefon kendi hoparlöründen
 * çıkan sesi (ör. "En yakın akaryakıt istasyonu...") mikrofonla tekrar
 * duyup YENİ bir kullanıcı cümlesi sanıyordu - cevabın içinde zaten
 * "akaryakıt istasyonu" geçtiği için komut KENDİ KENDİNİ tekrar
 * tetikliyordu. "Aynı soruya aralıklarla defalarca cevap verdi"
 * şikayetinin gerçek sebebi buydu. Artık tts.js konuşmaya başlarken
 * pauseListeningForSpeech(), bitirince resumeListeningAfterSpeech() çağırır.
 */
let pausedForSpeech = false;

/**
 * İzinleri kontrol eder/ister ve cihazda tanıma motorunun var olup olmadığını
 * doğrular. Dinlemeye başlamadan önce bir kez çağrılmalıdır.
 * @returns {Promise<boolean>}
 */
export async function ensureSpeechRecognitionReady() {
  try {
    const { available } = await SpeechRecognition.available();
    if (!available) {
      logWarn('stt', 'Cihazda konuşma tanıma motoru bulunamadı');
      return false;
    }

    const permission = await SpeechRecognition.requestPermissions();
    const granted = permission.speechRecognition === 'granted';
    if (!granted) {
      logWarn('stt', 'Konuşma tanıma izni verilmedi');
    }
    return granted;
  } catch (error) {
    logError('stt', 'Konuşma tanıma hazırlığı başarısız', error);
    return false;
  }
}

export async function initStt() {
  try {
    continuous = (await Preferences.get({ key: CONTINUOUS_KEY })).value === 'true';
  } catch (error) {
    logWarn('stt', 'Sürekli dinleme tercihi okunamadı', error);
  }
}

export const isContinuousListening = () => continuous;

/** @param {boolean} enabled */
export async function setContinuousListening(enabled) {
  continuous = enabled;
  if (enabled) { if (sessionActive) void startLoop(); } else stopLoop();
  await Preferences.set({ key: CONTINUOUS_KEY, value: String(enabled) });
}

/** Araç doğrulanınca çağrılır; sürekli dinleme yalnızca tercih açıksa başlar. */
export function startListeningMode() {
  sessionActive = true;
  if (continuous) void startLoop();
}

/** Araç bağlantısı bitince çağrılır. */
export function stopListeningMode() {
  sessionActive = false;
  stopLoop();
}

async function startLoop() {
  if (listeningModeActive || !await ensureSpeechRecognitionReady()) return;
  if (!continuous || !sessionActive || listeningModeActive) return;
  listeningModeActive = true;
  logInfo('stt', 'Sürekli dinleme başlatıldı');
  void listenOnce();
}

function stopLoop() {
  if (!listeningModeActive) return;
  listeningModeActive = false;
  if (!asked) stopRecognizer();
  logInfo('stt', 'Sürekli dinleme durduruldu');
}

const stopRecognizer = () => SpeechRecognition.stop().catch(() => { /* zaten durmuş */ });

function setAsked(value) {
  asked = value;
  listeningListeners.forEach((listener) => listener(value));
}

/** @param {(asked: boolean) => void} callback - Mikrofon düğmesiyle dinleme başlayınca/bitince. */
export function onListeningChange(callback) {
  listeningListeners.add(callback);
}

/** Mikrofon düğmesi: bir cümle dinler. Dinlerken yeniden basılırsa vazgeçilir. */
export async function askOnce() {
  if (asked) { setAsked(false); if (recognitionInFlight) stopRecognizer(); return; }
  setAsked(true);
  if (!await ensureSpeechRecognitionReady()) { setAsked(false); return; }
  void listenOnce(); // uygulama o an konuşuyorsa susunca başlar (resumeListeningAfterSpeech)
}

/**
 * TTS konuşmaya başlarken çağrılır - mikrofonun kendi sesini "duyup" komutu
 * yeniden tetiklemesini önlemek için dinlemeyi HEMEN durdurur (o an bir
 * tanıma isteği sürüyorsa onu da iptal eder).
 */
export function pauseListeningForSpeech() {
  pausedForSpeech = true;
  if (recognitionInFlight) {
    stopRecognizer();
  }
}

/**
 * TTS konuşmayı bitirdikten sonra çağrılır - dinleme modu hâlâ açıksa
 * yeniden başlatır.
 */
export function resumeListeningAfterSpeech() {
  pausedForSpeech = false;
  if ((listeningModeActive || asked) && !recognitionInFlight) {
    setTimeout(listenOnce, RESTART_DELAY_MS);
  }
}

/**
 * Tanınan cümlelere abone olur.
 * @param {(transcript: string, asked: boolean) => void} callback - asked: mikrofon düğmesiyle söylendi
 * @returns {() => void}
 */
export function onTranscript(callback) {
  transcriptListeners.add(callback);
  return () => transcriptListeners.delete(callback);
}

/**
 * Tek bir dinleme turu başlatır; sonuç geldiğinde dinleyicilere iletir ve
 * dinleme modu hâlâ açıksa döngüyü tekrarlar.
 */
async function listenOnce() {
  if ((!listeningModeActive && !asked) || recognitionInFlight || pausedForSpeech) return;

  recognitionInFlight = true;
  let timer = null;
  try {
    const result = await Promise.race([SpeechRecognition.start({
      language: LANGUAGE,
      maxResults: 1,
      partialResults: false,
      popup: false,
    }), new Promise((_, reject) => { timer = setTimeout(() => { stopRecognizer(); reject(new Error('Yanıt yok')); }, MAX_LISTEN_MS); })]);

    const transcript = result?.matches?.[0];
    const wasAsked = asked;
    if (asked && (transcript || !pausedForSpeech)) setAsked(false);
    if (transcript) {
      logInfo('stt', `Tanındı: "${transcript}"`);
      for (const listener of transcriptListeners) {
        try {
          listener(transcript, wasAsked);
        } catch (error) {
          logError('stt', 'Transkript dinleyicisi hata fırlattı', error);
        }
      }
    }
  } catch (error) {
    // Zaman aşımı / sessizlik gibi durumlar normaldir, sürekli hata basmaz.
    logWarn('stt', 'Bu turda tanıma alınamadı', error);
  } finally {
    clearTimeout(timer);
    recognitionInFlight = false;
    if (asked && !pausedForSpeech) setAsked(false);
    if (listeningModeActive && !pausedForSpeech) {
      setTimeout(listenOnce, RESTART_DELAY_MS);
    }
  }
}
