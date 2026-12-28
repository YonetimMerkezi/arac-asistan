/**
 * trip-recorder.js
 * ---------------------------------------------------------------------------
 * Yolculuk kaydı Bluetooth bağlantısıyla izlemeye başlar, fakat veritabanına
 * gerçek bir trips kaydı ancak araç anlamlı biçimde hareket ettikten sonra
 * yazılır. Böylece kontak/OBD testi, park halinde bağlantı ve uygulamanın
 * beklenmedik kapanması 0 km yolculuk üretmez.
 * ---------------------------------------------------------------------------
 */

import { onStateChange as onBluetoothStateChange } from '../bluetooth/bluetooth-manager.js';
import { onPosition } from '../core/gps-tracker.js';
import { setTripTracking, drainTripFixes } from '../core/background-service.js';
import { getLivePidValue, onLiveDataChange } from '../core/vehicle-live-data-store.js';
import { queryPid } from '../obd/elm327.js';
import { completeTripRoute } from './trip-gap-filler.js';
import { computeFuelStats } from '../fuel/fuel-stats.js';
import { listFuelPurchases } from '../data/fuel-repository.js';
import { syncReminders } from '../maintenance/maintenance-reminder.js';
import { readLitersPerHour } from '../fuel/instant-consumption.js';
import { createTrip, updateTripSummary, addTripPoint, deleteInvalidTrips, recoverUnfinishedTrips } from '../data/trip-repository.js';
import { haversineDistanceKm } from './geo-utils.js';
import { logError, logInfo, logWarn } from '../core/logger.js';

const MIN_POINT_INTERVAL_MS = 4000;
const FUEL_SAMPLE_INTERVAL_MS = 3000;
/** 50 metrenin altındaki oturumlar yolculuk sayılmaz. */
const MIN_SAVE_DISTANCE_KM = 0.05;
/** Adaptör bu süre içinde geri bağlanırsa AYNI yolculuk sürer (sürüşteki kısa kopmalar kaydı bölmesin). */
const RESUME_WINDOW_MS = 5 * 60 * 1000;
/** Özet bu aralıkla veritabanına yazılır: uygulama aniden kapanırsa yolculuk kaybolmasın. */
const CHECKPOINT_MS = 30000;
/** Bundan küçük yer değişimleri GPS oynamasıdır, mesafeye eklenmez (km). */
const MIN_STEP_KM = 0.008;
/** İki nokta arası bu hızdan fazlasını gerektiren sıçramalar mesafeye eklenmez (km/s). */
const MAX_PLAUSIBLE_KMH = 220;
/** Konum bu süreden uzun kesildiyse aradaki yol, aracın kendi hızından (OBD) hesaplanır; düz çizgi kısa kalır. */
const POSITION_GAP_MS = 15000;
/** Araç bu kadar süre hiç hareket etmezse (park, adaptör takılı) arka planda konum bırakılır. */
const IDLE_RELEASE_MS = 15 * 60 * 1000;
/** WebView'e bu süre konum gelmediyse önce Android servisinde birikenler işlenir. */
const DRAIN_AFTER_MS = 5000;
/** Servisten gelen, doğruluğu bundan kötü (m) konumlar kullanılmaz. */
const MAX_FIX_ACCURACY_M = 60;

/**
 * @typedef {Object} ActiveTripState
 * @property {number|null} tripId
 * @property {number} startedAt
 * @property {number} distanceKm
 * @property {number} maxSpeedKmh
 * @property {number} fuelUsedLiters
 * @property {{lat: number, lng: number, at: number}|null} anchor - Mesafenin en son sayıldığı nokta.
 * @property {number} obdKm - Son çapadan beri OBD hızından hesaplanan yol.
 * @property {number} obdAt - Son OBD hız ölçümünün zamanı.
 * @property {number} movedAt - Son hareket zamanı.
 * @property {number} lastPointAt - Son saklanan GPS noktasının zamanı.
 * @property {{at: number, distanceKm: number, maxSpeedKmh: number}|null} gap - Bağlantı koptuğu andaki durum.
 * @property {{lat:number,lng:number,speedKmh:number,at:number}[]} pendingPoints
 * @property {Promise<number>|null} persistencePromise
 */

/** @type {ActiveTripState|null} */
let active = null;
let unsubscribePosition = null;
let unsubscribeSpeed = null;
let fuelSampleInterval = null;
let gapTimer = null;
let checkpointTimer = null;
let unsubscribeBluetooth = null;

export function initTripRecorder() {
  if (unsubscribeBluetooth) return;

  // Yarım kalmış yolculukları tamamla, 0 km'lik kayıtları temizle.
  void recoverUnfinishedTrips(MIN_SAVE_DISTANCE_KM).then(deleteInvalidTrips).catch((error) => {
    logWarn('trip-recorder', 'Eski geçersiz yolculuklar temizlenemedi', error);
  });

  unsubscribeBluetooth = onBluetoothStateChange((state) => {
    if (state.status === 'connected') {
      if (!active) startTrip();
      else if (active.gap) resumeTrip();
    } else if (active && !active.gap) {
      pauseTrip();
    }
  });

  logInfo('trip-recorder', 'Yolculuk kaydı modülü başlatıldı; gerçek hareket bekleniyor.');
}

export function getActiveTripStats() {
  if (!active) return null;
  return {
    tripId: active.tripId,
    startedAt: active.startedAt,
    distanceKm: active.distanceKm,
    maxSpeedKmh: active.maxSpeedKmh,
  };
}

export function disposeTripRecorder() {
  unsubscribeBluetooth?.();
  unsubscribeBluetooth = null;
  if (active) void stopTrip();
}

/**
 * Bluetooth bağlandığında yalnızca bellekte aday yolculuk açılır.
 * SQLite satırı burada oluşturulmaz.
 */
function startTrip() {
  active = {
    tripId: null,
    startedAt: Date.now(),
    distanceKm: 0,
    maxSpeedKmh: 0,
    fuelUsedLiters: 0,
    anchor: null,
    obdKm: 0,
    obdAt: 0,
    movedAt: Date.now(),
    lastPointAt: 0,
    lastFixAt: 0,
    draining: null,
    queued: [],
    gap: null,
    pendingPoints: [],
    persistencePromise: null,
  };

  unsubscribePosition = onPosition(handleTripPosition);
  unsubscribeSpeed = onLiveDataChange(handleObdSpeed);
  void setTripTracking(true);
  startFuelSampling();
  checkpointTimer = setInterval(checkpoint, CHECKPOINT_MS);
  document.addEventListener('visibilitychange', drainWhenVisible);
  logInfo('trip-recorder', 'Aday yolculuk başladı; 50 m hareket bekleniyor.');
}

/** Bağlantı koptu: kısa bir kopma olabilir. Konumlar bellekte bekletilir; geri gelmezse yolculuk kopma anında biter. */
function pauseTrip() {
  active.gap = { at: Date.now(), distanceKm: active.distanceKm, maxSpeedKmh: active.maxSpeedKmh };
  stopFuelSampling();
  clearTimeout(gapTimer);
  gapTimer = setTimeout(() => void stopTrip(), RESUME_WINDOW_MS);
}

function resumeTrip() {
  clearTimeout(gapTimer);
  // Zamanlayıcı uyku yüzünden gecikmiş olabilir: süre dolduysa bu yeni bir yolculuktur.
  if (Date.now() - active.gap.at > RESUME_WINDOW_MS) {
    void stopTrip();
    startTrip();
    return;
  }
  active.gap = null;
  startFuelSampling();
  void flushPendingPoints(active);
  logInfo('trip-recorder', 'Bağlantı geri geldi; yolculuk kaldığı yerden sürüyor.');
}

/** Bellekte bekleyen GPS noktalarını yolculuğa yazar. */
async function flushPendingPoints(state) {
  if (state.tripId == null) return;
  for (const point of state.pendingPoints.splice(0)) {
    try {
      await addTripPoint(state.tripId, point.lat, point.lng, point.speedKmh, point.at);
    } catch (error) {
      logWarn('trip-recorder', 'Bekleyen GPS noktası kaydedilemedi', error);
    }
  }
}

function summaryOf(state, endedAt) {
  const durationS = Math.max(0, Math.round((endedAt - state.startedAt) / 1000));
  return {
    distance_km: round2(state.distanceKm),
    avg_speed_kmh: durationS > 0 ? round2(state.distanceKm / (durationS / 3600)) : 0,
    max_speed_kmh: round2(state.maxSpeedKmh),
    fuel_used_l: round2(state.fuelUsedLiters),
    duration_s: durationS,
  };
}

function drainWhenVisible() {
  if (document.visibilityState === 'visible' && active) void drain(active);
}

/** Servisteki konumları, bu arada gelenlerle birlikte ölçüm sırasına göre işler. */
function drain(state) {
  state.draining ??= drainTripFixes().then((fixes) => {
    const usable = fixes.filter((f) => f.measuredAt >= state.startedAt && f.accuracy <= MAX_FIX_ACCURACY_M);
    const all = [...usable, ...state.queued.splice(0)].sort((a, b) => a.measuredAt - b.measuredAt);
    for (const fix of all) processFix(state, fix);
    state.draining = null;
  });
  return state.draining;
}

function checkpoint() {
  if (active) void drain(active);
  if (active && Date.now() - active.movedAt > IDLE_RELEASE_MS) void setTripTracking(false);
  if (!active || active.tripId == null || active.gap) return;
  updateTripSummary(active.tripId, summaryOf(active, Date.now())).catch((error) => {
    logWarn('trip-recorder', 'Ara kayıt yazılamadı', error);
  });
}

async function ensureTripPersisted(state) {
  if (state.tripId != null) return state.tripId;
  if (state.persistencePromise) return state.persistencePromise;
  if (state.distanceKm < MIN_SAVE_DISTANCE_KM) return -1;

  state.persistencePromise = (async () => {
    const tripId = await createTrip(state.startedAt);
    state.tripId = tripId;

    await flushPendingPoints(state);

    logInfo('trip-recorder', `Gerçek yolculuk kaydı açıldı (id: ${tripId}, ${round2(state.distanceKm)} km)`);
    return tripId;
  })().catch((error) => {
    state.persistencePromise = null;
    logError('trip-recorder', 'Yolculuk DB kaydı açılamadı', error);
    return -1;
  });

  return state.persistencePromise;
}

async function stopTrip() {
  if (!active) return;
  const finished = active;
  active = null;
  clearTimeout(gapTimer);
  clearInterval(checkpointTimer);
  document.removeEventListener('visibilitychange', drainWhenVisible);
  const endedAt = finished.gap?.at ?? Date.now();
  if (finished.gap) {
    // Araç durdu, telefon belki yürüyerek taşındı: kopmadan sonrası yolculuğa sayılmaz.
    finished.distanceKm = finished.gap.distanceKm;
    finished.maxSpeedKmh = finished.gap.maxSpeedKmh;
    finished.pendingPoints = finished.pendingPoints.filter((p) => p.at <= endedAt);
  }

  unsubscribePosition?.();
  unsubscribePosition = null;
  unsubscribeSpeed?.();
  unsubscribeSpeed = null;
  void setTripTracking(false);
  stopFuelSampling();
  if (!finished.gap) await drain(finished);

  // Araç 50 m bile gitmediyse DB'de hiçbir satır oluşturulmaz.
  if (finished.distanceKm < MIN_SAVE_DISTANCE_KM) {
    logInfo('trip-recorder', `Hareketsiz/çok kısa oturum yok sayıldı (${round2(finished.distanceKm)} km)`);
    return;
  }

  const tripId = await ensureTripPersisted(finished);
  if (tripId < 0) return;

  try {
    const { costPerKm } = computeFuelStats(await listFuelPurchases(500));
    await updateTripSummary(tripId, {
      end_time: endedAt,
      ...summaryOf(finished, endedAt),
      fuel_cost: costPerKm === null ? null : round2(finished.distanceKm * costPerKm),
    });
    void syncReminders();
    void completeTripRoute(tripId);
    logInfo('trip-recorder', `Yolculuk bitti (id: ${tripId}, ${round2(finished.distanceKm)} km)`);
  } catch (error) {
    logError('trip-recorder', 'Yolculuk özeti kaydedilemedi', error);
  }
}

function handleTripPosition(position) {
  if (!active) return;
  const state = active;
  const measuredAt = position.measuredAt ?? position.timestamp;
  const fix = { ...position, measuredAt };
  if (state.draining) { state.queued.push(fix); return; }
  if (state.lastFixAt && measuredAt - state.lastFixAt > DRAIN_AFTER_MS) {
    state.queued.push(fix);
    void drain(state);
    return;
  }
  processFix(state, fix);
}

function processFix(state, position) {
  const { latitude, longitude, speedKmh } = position;
  const now = position.measuredAt;
  if (now <= state.lastFixAt) return; // aynı ölçüm servisten ve WebView'den ayrı ayrı gelebilir
  state.lastFixAt = now;
  addDistance(state, position, now);
  state.maxSpeedKmh = Math.max(state.maxSpeedKmh, speedKmh || 0);

  if (now - state.lastPointAt >= MIN_POINT_INTERVAL_MS) {
    state.lastPointAt = now;
    const point = { lat: latitude, lng: longitude, speedKmh: speedKmh || 0, at: now };
    if (state.tripId != null && !state.gap) {
      addTripPoint(state.tripId, point.lat, point.lng, point.speedKmh, point.at).catch((error) => {
        logWarn('trip-recorder', 'GPS noktası kaydedilemedi', error);
      });
    } else {
      // Hareket doğrulanana (ya da kopan bağlantı geri gelene) kadar bellekte bekler.
      state.pendingPoints.push(point);
      if (state.pendingPoints.length > (state.tripId == null ? 30 : 200)) state.pendingPoints.shift();
    }
  }

  if (state.tripId == null && !state.gap && state.distanceKm >= MIN_SAVE_DISTANCE_KM) {
    void ensureTripPersisted(state);
  }
}

/** Kat edilen yolu ekler; araç dururken GPS oynaması mesafe ve sahte yolculuk üretmez. */
function addDistance(state, position, now) {
  const here = { lat: position.latitude, lng: position.longitude, at: now };
  const setAnchor = () => { state.anchor = here; state.obdKm = 0; };
  if (!state.anchor) { setAnchor(); return; }

  const gapMs = now - state.anchor.at;
  // Araç hızı "şu an"a aittir: gecikmiş konumlarda kullanılmaz (şu an duruyor olmak o anki yolu silmesin).
  if (gapMs < POSITION_GAP_MS && Date.now() - now < 5000 && position.speedSource === 'obd' && position.speedKmh === 0) { setAnchor(); return; }

  const stepKm = haversineDistanceKm(state.anchor.lat, state.anchor.lng, here.lat, here.lng);
  const slow = (position.speedKmh || 0) < 3;
  const noiseKm = slow ? Math.max(MIN_STEP_KM, (Number(position.accuracy) || 0) / 1000) : MIN_STEP_KM;
  if (stepKm < noiseKm) return; // çapa yerinde kalır: gerçek yavaş ilerleme birikince sayılır

  const hours = Math.max(1, gapMs) / 3600000;
  if (stepKm / hours <= MAX_PLAUSIBLE_KMH) {
    state.distanceKm += gapMs > POSITION_GAP_MS ? Math.max(stepKm, state.obdKm) : stepKm;
  }
  setAnchor();
  markMoving(state);
}

function markMoving(state) {
  state.movedAt = Date.now();
  if (!state.gap && state === active) void setTripTracking(true);
}

/** Aracın hızından yol: konum kesikken mesafe bununla doğru kalır. */
function handleObdSpeed(pid, entry) {
  if (!active || pid !== '0D' || !Number.isFinite(entry.value)) return;
  const elapsed = entry.updatedAt - active.obdAt;
  // Uzun aralıkta hız bilinmiyor demektir; varsayımla yol eklenmez.
  if (active.obdAt && elapsed > 0 && elapsed <= 10000) active.obdKm += entry.value * (elapsed / 3600000);
  active.obdAt = entry.updatedAt;
  if (entry.value > 5) markMoving(active);
}

function startFuelSampling() {
  let sampleInFlight = false;

  let lastSampleAt = Date.now();

  fuelSampleInterval = setInterval(async () => {
    if (!active || sampleInFlight) return;
    sampleInFlight = true;
    try {
      if (!getLivePidValue('0D')) await queryPid('0D'); // Panel kapalıyken de hız (yol hesabı) sürsün
      const litersPerHour = await readLitersPerHour();
      const now = Date.now();
      // Okuma gecikebilir: sabit aralık değil, gerçekten geçen süre kullanılır (uyku sonrası en çok 15 sn).
      const elapsedMs = Math.min(now - lastSampleAt, 15000);
      lastSampleAt = now;
      if (litersPerHour !== null && active) active.fuelUsedLiters += litersPerHour * (elapsedMs / 3600000);
    } catch (error) {
      logWarn('trip-recorder', 'Yakıt örneklemesi başarısız', error);
    } finally {
      sampleInFlight = false;
    }
  }, FUEL_SAMPLE_INTERVAL_MS);
}

function stopFuelSampling() {
  if (fuelSampleInterval) {
    clearInterval(fuelSampleInterval);
    fuelSampleInterval = null;
  }
}

function round2(n) {
  return Math.round(n * 100) / 100;
}
