/**
 * gear-advisor.js
 * ---------------------------------------------------------------------------
 * Canlı devir/hız verisinden vites gösterimi ve sesli vites önerisi.
 *
 * Hesap obd/gear-model.js'tedir; bu dosya veriyi besler, öğrenilenleri ve ayarları cihazda saklar,
 * ekranlara haber verir ve gerektiğinde konuşur. Vites sensörü okunmaz: debriyaja basılıyken, boşta,
 * dururken ve geri viteste vites bilinemez (null).
 * ---------------------------------------------------------------------------
 */

import { Preferences } from '@capacitor/preferences';
import { GearModel, adviseGear } from '../obd/gear-model.js';
import { onLiveDataChange, getLivePidValue } from './vehicle-live-data-store.js';
import { speak, isSpeaking } from '../voice/tts.js';
import { beepGear } from './beeper.js';
import { logInfo, logWarn } from './logger.js';

const SETTINGS_KEY = 'sda_gear_settings';
const MODEL_KEY = 'sda_gear_model_v1';

/**
 * Devirden sonra hız bu süre (ms) içinde okunduysa ikisi eşleştirilir. Yavaş adaptör/araçta ve arka planda
 * aralık 700 ms'yi aşıyor, eski dar sınır yüzünden vites hiç hesaplanmıyordu; hız artık devrin okunduğu ana
 * oranlanarak (ara değer) bulunur.
 */
const PAIR_MS = 2500;
/** Bu süre veri gelmezse vites gösterimi kapanır. */
const INACTIVE_MS = 8000;
const SAVE_EVERY_MS = 30000;
/** İki sesli öneri arası en az süre (art arda 2-3-4 geçişine yetişsin); aynı öneri uygulanmazsa bu kadar sonra yinelenir. */
const MIN_GAP_MS = 2500;
const REPEAT_MS = 30000;
/** Öneri uygulanana kadar bip bu aralıkla, en çok bu kadar kez yinelenir. */
const BEEP_GAP_MS = 2500;
const BEEP_COUNT = 4;
const UP_AFTER_DOWN_MS = 8000;
/** Motor yükü bundan eskiyse kullanılmaz (ms). */
const LOAD_MAX_AGE_MS = 3000;
/** İvme bu süreden (ms) hesaplanır. */
const ACCEL_WINDOW_MS = 1600;
/** Bip ile sözün üst üste binmemesi için söz bu kadar sonra başlar. */
const SPEAK_AFTER_BEEP_MS = 450;

const TO_GEAR = ['', 'bire', 'ikiye', 'üçe', 'dörde', 'beşe', 'altıya'];
const ORDINAL = ['', 'Birinci', 'İkinci', 'Üçüncü', 'Dördüncü', 'Beşinci', 'Altıncı'];

/**
 * @typedef {Object} GearSettings
 * @property {'manual'|'auto'} transmission - otomatikte özellik kapalıdır
 * @property {0|5|6} gearCount - 0: kendisi bulsun
 * @property {'petrol'|'diesel'} fuel
 * @property {boolean} advice - sesli "artır/düşür"
 * @property {boolean} announce - her vites değişiminde "üçüncü vites"
 * @property {-1|0|1} shift - numara düzeltmesi
 */

/** @type {GearSettings} */
let settings = { transmission: 'manual', gearCount: 0, fuel: 'petrol', advice: true, announce: false, shift: 0 };
let model = new GearModel();
let started = false;

/** @typedef {{active: boolean, ready: boolean, progress: number, gear: number|null, advice: {type: 'up'|'down', gear: number}|null}} GearState */
/** @type {GearState} */
let state = { active: false, ready: false, progress: 0, gear: null, advice: null };

/** @type {Set<(state: GearState) => void>} */
const listeners = new Set();

let sampleQueued = false;
let lastSampleAt = 0;
let lastSpeed = null;
let lastSavedAt = 0;
let speeds = [];
let candidate = { key: '', since: 0 };
let lastSpoken = { key: '', at: 0 };
let announcedGear = null;
let lastDownAt = 0;
let beeps = { key: '', count: 0, at: 0 };

export const isGearFeatureOn = () => settings.transmission === 'manual';
export const getGearSettings = () => ({ ...settings });
export const getGearState = () => state;

/** Her ölçümde (saniyede birkaç kez) çağrılır. */
export function onGearChange(callback) {
  listeners.add(callback);
  callback(state);
  return () => listeners.delete(callback);
}

function emit(next) {
  state = next;
  listeners.forEach((fn) => { try { fn(state); } catch (error) { logWarn('gear-advisor', 'Dinleyici hatası', error); } });
}

/** Ekranda görünen numara (kullanıcının düzeltmesi uygulanmış). */
const shown = (gear) => (gear === null ? null : Math.max(1, Math.min(6, gear + settings.shift)));

/** Kayıtlı ayarları ve öğrenilen oranları yükler, veriyi dinlemeye başlar. */
export async function initGearAdvisor() {
  if (started) return;
  started = true;
  try {
    const [s, m] = await Promise.all([Preferences.get({ key: SETTINGS_KEY }), Preferences.get({ key: MODEL_KEY })]);
    if (s.value) settings = { ...settings, ...JSON.parse(s.value) };
    model = new GearModel({ bins: m.value ? JSON.parse(m.value).bins : null, maxGears: settings.gearCount || 6 });
  } catch (error) {
    logWarn('gear-advisor', 'Vites kaydı okunamadı, yeniden öğrenilecek', error);
  }
  onLiveDataChange((pid) => {
    if (pid !== '0D') return; // devir hızdan hemen önce okunur: hız gelince ikisi de hazırdır
    // Birlikte okunan devir ve hız art arda, aynı anda gelir: ikisi de yazıldıktan sonra TEK ölçüm sayılır.
    if (sampleQueued) return;
    sampleQueued = true;
    queueMicrotask(() => { sampleQueued = false; onSample(); });
  });
  setInterval(() => {
    if (state.active && Date.now() - lastSampleAt > INACTIVE_MS) { void saveModel(); emit({ ...state, active: false, gear: null, advice: null }); }
  }, 1000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') void saveModel(); });
}

/** @param {Partial<GearSettings>} partial */
export async function setGearSettings(partial) {
  settings = { ...settings, ...partial };
  if ('gearCount' in partial) model = new GearModel({ bins: model.bins, maxGears: settings.gearCount || 6 });
  emit({ ...state, active: state.active && isGearFeatureOn(), ready: model.ready, progress: model.progress, gear: null, advice: null });
  await save(SETTINGS_KEY, settings);
}

/** Öğrenilenleri siler (başka araca geçince). */
export async function resetGearLearning() {
  model = new GearModel({ maxGears: settings.gearCount || 6 });
  emit({ ...state, ready: false, progress: 0, gear: null, advice: null });
  await saveModel();
}

async function save(key, value) {
  try {
    await Preferences.set({ key, value: JSON.stringify(value) });
  } catch (error) {
    logWarn('gear-advisor', 'Vites kaydı yazılamadı', error);
  }
}

async function saveModel() {
  lastSavedAt = Date.now();
  await save(MODEL_KEY, model);
}

function onSample() {
  if (!isGearFeatureOn()) return;
  const rpmEntry = getLivePidValue('0C');
  const speedEntry = getLivePidValue('0D');
  const at = Date.now();
  if (!rpmEntry || !speedEntry) return;
  const previous = lastSpeed;
  lastSpeed = { at: speedEntry.updatedAt, value: speedEntry.value };
  const gapMs = speedEntry.updatedAt - rpmEntry.updatedAt;
  if (Math.abs(gapMs) > PAIR_MS) return;
  const rpm = rpmEntry.value;
  let speed = speedEntry.value;
  if (gapMs > 100 && previous && previous.at < rpmEntry.updatedAt && speedEntry.updatedAt - previous.at <= 2 * PAIR_MS) {
    speed = previous.value + (speed - previous.value) * ((rpmEntry.updatedAt - previous.at) / (speedEntry.updatedAt - previous.at));
  }
  lastSampleAt = at;

  const wasReady = model.ready;
  model.add(rpm, speed, at);
  if (!wasReady && model.ready) logInfo('gear-advisor', `Vites oranları öğrenildi: ${[...model.gears].map(([g, l]) => `${g}=${Math.exp(l).toFixed(1)}`).join(' ')}`);
  if (at - lastSavedAt > SAVE_EVERY_MS) void saveModel();

  const gear = model.detect(rpm, speed, at);
  speeds.push({ at, speed });
  while (speeds.length > 2 && at - speeds[1].at >= ACCEL_WINDOW_MS) speeds.shift();
  const span = (at - speeds[0].at) / 1000;
  const accel = span >= 1 ? (speed - speeds[0].speed) / span : 0;
  const loadEntry = getLivePidValue('04');
  const load = loadEntry && at - loadEntry.updatedAt <= LOAD_MAX_AGE_MS ? loadEntry.value : null;
  let raw = adviseGear({ model, gear, rpm, speed, load, accel, diesel: settings.fuel === 'diesel' });

  // Az önce düşürülen vites hemen geri artırtılmasın (yokuşta bir düşür bir artır demesin).
  if (raw?.type === 'up' && at - lastDownAt < UP_AFTER_DOWN_MS) raw = null;
  const key = raw ? `${raw.type}${raw.gear}` : '';
  if (key !== candidate.key) candidate = { key, since: at };
  const due = raw && at - candidate.since >= raw.holdMs;
  if (due && raw.type === 'down') lastDownAt = at;
  const advice = due ? { type: raw.type, gear: shown(raw.gear) } : null;

  emit({ active: true, ready: model.ready, progress: model.progress, gear: shown(gear), advice });
  beepAdvice(due ? key : '', raw?.type, at);
  if (gear !== null) speakGear(shown(gear), advice, gear, at);
}

function beepAdvice(key, type, at) {
  if (key !== beeps.key) beeps = { key, count: 0, at: 0 };
  if (!key || beeps.count >= BEEP_COUNT || at - beeps.at < BEEP_GAP_MS) return;
  beeps = { key, count: beeps.count + 1, at };
  beepGear(type);
}

function speakGear(gear, advice, rawGear, at) {
  if (isSpeaking()) return; // yön tarifinin arkasına kuyruklanıp geç kalmasın; hâlâ geçerliyse sonra söylenir
  if (advice && settings.advice) {
    const key = `${rawGear}${advice.type}`;
    if (at - lastSpoken.at >= (key === lastSpoken.key ? REPEAT_MS : MIN_GAP_MS)) {
      lastSpoken = { key, at };
      announcedGear = gear;
      const text = `Vites ${advice.type === 'up' ? 'artır' : 'düşür'}, ${TO_GEAR[advice.gear]}.`;
      setTimeout(() => void speak(text), SPEAK_AFTER_BEEP_MS);
      return;
    }
  }
  if (settings.announce && gear !== announcedGear) {
    announcedGear = gear;
    void speak(`${ORDINAL[gear]} vites.`);
  }
}

/** "Kaçıncı vitesteyim" sesli komutunun yanıtı. */
export function describeGear() {
  if (!isGearFeatureOn()) return 'Vites takibi ayarlarda kapalı.';
  if (!state.active) return 'Araçtan devir ve hız bilgisi alınamıyor.';
  if (!state.ready) return 'Vites oranlarını henüz öğreniyorum. Biraz daha sürmemiz gerekiyor.';
  if (state.gear === null) return 'Şu an viteste görünmüyorsun.';
  return `${ORDINAL[state.gear]} vitestesin.${state.advice ? ` Vitesi ${state.advice.type === 'up' ? 'artırıp' : 'düşürüp'} ${TO_GEAR[state.advice.gear]} geçebilirsin.` : ''}`;
}
