/**
 * beeper.js
 * ---------------------------------------------------------------------------
 * Bip uyarıları (sesli asistandan bağımsız; asistan kapalıyken de çalışır).
 *
 *  - Hız: sınıra yaklaşırken birkaç aralıklı bip; sınır aşılınca sürekli, aştıkça hızlanan bip.
 *  - Vites: "artır" için yükselen, "düşür" için alçalan çift ton.
 *
 * Tonlar Web Audio ile üretilir, ses dosyası yoktur.
 * ---------------------------------------------------------------------------
 */

import { Preferences } from '@capacitor/preferences';
import { logWarn } from './logger.js';

const STORAGE_KEY = 'sda_beep_settings';

/** Sınırın bu kadar (km/sa) altından itibaren "yaklaşıyorsun" bipi verilir. */
const APPROACH_KMH = 5;
/** Yaklaşma bipleri bu sayıdan sonra susar: sınırda sabit giden sürücüyü yormasın. */
const APPROACH_BEEPS = 4;
/** Yaklaşma bipinin yeniden kurulması için bölgenin bu kadar (km/sa) altına inilmelidir. */
const REARM_KMH = 4;
/** Hız bilgisi bu süre (ms) yenilenmezse bip susar. */
const STALE_MS = 4000;

/** @typedef {{speed: boolean, gear: boolean, volume: 0.35|0.65|1}} BeepSettings */
/** @type {BeepSettings} */
let settings = { speed: true, gear: true, volume: 0.65 };

/** @type {AudioContext|null} */
let audio = null;

export const getBeepSettings = () => ({ ...settings });

export async function initBeeper() {
  // Tarayıcı kuralı gereği ses bağlamı ilk dokunuşta da uyandırılır.
  document.addEventListener('pointerdown', () => { void audio?.resume?.(); }, { passive: true });
  try {
    const { value } = await Preferences.get({ key: STORAGE_KEY });
    if (value) settings = { ...settings, ...JSON.parse(value) };
  } catch (error) {
    logWarn('beeper', 'Bip ayarları okunamadı', error);
  }
}

/** @param {Partial<BeepSettings>} partial */
export async function setBeepSettings(partial) {
  settings = { ...settings, ...partial };
  if (!settings.speed) stopSpeedBeep();
  await Preferences.set({ key: STORAGE_KEY, value: JSON.stringify(settings) });
}

/**
 * Tonları art arda çalar.
 * @param {{hz: number, ms: number, gapMs?: number}[]} tones
 */
function play(tones) {
  try {
    audio ??= new AudioContext();
    if (audio.state === 'suspended') void audio.resume();
    let at = audio.currentTime + 0.01;
    for (const { hz, ms, gapMs = 0 } of tones) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'square'; // yol gürültüsünde sinüsten daha iyi duyulur
      osc.frequency.value = hz;
      const end = at + ms / 1000;
      // Kısa giriş/çıkış: hoparlörde "tık" sesi olmasın.
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(settings.volume * 0.5, at + 0.008);
      gain.gain.setValueAtTime(settings.volume * 0.5, end - 0.015);
      gain.gain.linearRampToValueAtTime(0, end);
      osc.connect(gain).connect(audio.destination);
      osc.start(at);
      osc.stop(end);
      at = end + gapMs / 1000;
    }
  } catch (error) {
    logWarn('beeper', 'Bip çalınamadı', error);
  }
}

const APPROACH_TONE = [{ hz: 880, ms: 90 }];
const OVER_TONE = [{ hz: 1480, ms: 110 }];

/* ---------------------------------------------------------------- hız */

const speedState = { limit: null, speed: 0, over: 0, at: 0, approachCount: 0, timer: null };

/** Sıradaki bipe kadar bekleme (ms); null: sus. */
export function speedBeepInterval({ limit, speed, tolerance, approachCount }) {
  if (limit === null) return null;
  const excess = speed - limit;
  // Sınırı az aşınca ~1 sn'de bir, 20 km/sa ve üstünde saniyede ~5 bip.
  if (excess > tolerance) return Math.max(200, 1000 - (excess - tolerance) * 47);
  if (excess >= -APPROACH_KMH && approachCount < APPROACH_BEEPS) return 1500 - ((excess + APPROACH_KMH) / (APPROACH_KMH + tolerance)) * 600;
  return null;
}

function stopSpeedBeep() {
  clearTimeout(speedState.timer);
  speedState.timer = null;
}

/**
 * Her konumda çağrılır (maps/speed-warning.js).
 * @param {{limit: number|null, speedKmh: number, tolerance: number}} s - limit null: uyarı yok (bilinmiyor ya da yavaşlama süresi).
 */
export function updateSpeedBeep({ limit, speedKmh, tolerance }) {
  if (limit !== speedState.limit) speedState.approachCount = 0;
  if (limit !== null && speedKmh < limit - APPROACH_KMH - REARM_KMH) speedState.approachCount = 0;
  Object.assign(speedState, { limit, speed: speedKmh, tolerance, at: Date.now() });
  if (!settings.speed || speedState.timer) return;
  if (speedBeepInterval(speedState) !== null) tick();
}

function tick() {
  speedState.timer = null;
  if (!settings.speed || Date.now() - speedState.at > STALE_MS) return;
  const wait = speedBeepInterval(speedState);
  if (wait === null) return;
  const over = speedState.speed - speedState.limit > speedState.tolerance;
  play(over ? OVER_TONE : APPROACH_TONE);
  // Aşımdan dönerken yaklaşma bipi yeniden başlamasın.
  speedState.approachCount = over ? APPROACH_BEEPS : speedState.approachCount + 1;
  speedState.timer = setTimeout(tick, wait);
}

/* ---------------------------------------------------------------- vites */

/** @param {'up'|'down'} type */
export function beepGear(type) {
  if (!settings.gear) return;
  play(type === 'up'
    ? [{ hz: 780, ms: 100, gapMs: 40 }, { hz: 1180, ms: 150 }]
    : [{ hz: 1000, ms: 100, gapMs: 40 }, { hz: 620, ms: 190 }]);
}

/** Ayarlardaki "Dinle": yaklaşma, aşım (hızlanan), vites artır, vites düşür. */
export function playBeepDemo() {
  play([
    { hz: 880, ms: 90, gapMs: 500 }, { hz: 880, ms: 90, gapMs: 500 },
    ...[420, 330, 240, 170, 120].map((gapMs) => ({ hz: 1480, ms: 110, gapMs })), { hz: 1480, ms: 110, gapMs: 900 },
    { hz: 780, ms: 100, gapMs: 40 }, { hz: 1180, ms: 150, gapMs: 800 },
    { hz: 1000, ms: 100, gapMs: 40 }, { hz: 620, ms: 190 },
  ]);
}
