/**
 * speed-camera-service.js
 * ---------------------------------------------------------------------------
 * Sabit hız denetim noktalarına (OSM'de highway=speed_camera olarak
 * etiketlenmiş, herkese açık haritalama verisi) yaklaşınca sesli uyarı verir.
 *
 * ÖNEMLİ: Bu, aktif polis radarı TESPİTİ (RF alıcısı) DEĞİLDİR - yalnızca
 * herkese açık OSM haritalama verisindeki SABİT nokta konumlarını gösterir
 * (Yandex Navi, Google Maps gibi uygulamaların da yaptığı gibi).
 * ---------------------------------------------------------------------------
 */

import { queryNearbyTaggedNodes } from './overpass-client.js';
import { onPosition } from '../core/gps-tracker.js';
import { haversineDistanceKm, bearingDeg, angleDiff } from '../trip/geo-utils.js';
import { speak } from '../voice/tts.js';
import { logInfo } from '../core/logger.js';

/** @type {number} Bu yarıçap (metre) içindeki noktalar getirilir. */
const SEARCH_RADIUS_METERS = 2000;

/** @type {number} Önbelleği tazelemek için araç en az bu kadar (metre) yol almalı. */
const REFRESH_DISTANCE_METERS = 800;

/** @type {number} Bu mesafeye (metre) yaklaşınca sesli uyarı verilir. */
const ALERT_DISTANCE_METERS = 500;

/** Uyarılmış noktadan bu kadar (metre) uzaklaşınca uyarı yeniden kurulur. */
const REARM_DISTANCE_METERS = 1500;

/** @typedef {{lat: number, lon: number, alerted: boolean}} CameraPoint */

/** @type {CameraPoint[]} */
let cachedCameras = [];

/** @type {{lat: number, lon: number}|null} */
let lastRefreshLocation = null;

/** @type {(() => void)|null} */
let unsubscribe = null;

/** @type {Set<(cameras: CameraPoint[]) => void>} Harita ekranı gibi görsel tüketiciler için abonelik. */
const updateListeners = new Set();

/**
 * Şu an önbellekteki (en son konum çevresinde bulunan) sabit noktaları döndürür.
 * Harita ekranının ikon çizebilmesi için - sesli uyarı akışından BAĞIMSIZ.
 * @returns {CameraPoint[]}
 */
export function getCachedCameras() {
  return cachedCameras;
}

/**
 * Önbellek her tazelendiğinde (yeni konum çevresinde nokta bulunduğunda)
 * çağrılır - harita ekranı bunu dinleyip ikonlarını güncel tutar.
 * @param {(cameras: CameraPoint[]) => void} callback
 * @returns {() => void} Aboneliği iptal eden fonksiyon.
 */
export function onCamerasUpdate(callback) {
  updateListeners.add(callback);
  if (cachedCameras.length > 0) {
    queueMicrotask(() => callback(cachedCameras));
  }
  return () => updateListeners.delete(callback);
}

/**
 * Hız denetim noktası izleyicisini başlatır.
 */
export function initSpeedCameraService() {
  if (unsubscribe) return;
  unsubscribe = onPosition(handlePosition);
  logInfo('speed-camera-service', 'Hız denetim noktası izleyicisi başlatıldı');
}

/**
 * İzleyiciyi durdurur (bellek sızıntısı önleme).
 */
export function disposeSpeedCameraService() {
  unsubscribe?.();
  unsubscribe = null;
  cachedCameras = [];
  lastRefreshLocation = null;
}

/**
 * @param {import('../core/gps-tracker.js').LivePosition} position
 */
async function handlePosition(position) {
  const { latitude, longitude } = position;

  const needsRefresh = !lastRefreshLocation
    || haversineDistanceKm(lastRefreshLocation.lat, lastRefreshLocation.lon, latitude, longitude) * 1000 > REFRESH_DISTANCE_METERS;

  if (needsRefresh) {
    await refreshCameras(latitude, longitude);
  }

  checkProximity(position);
}

/**
 * Overpass'ten yakındaki sabit noktaları çeker ve önbelleği günceller.
 * @param {number} lat
 * @param {number} lon
 */
const cameraKey = (c) => `${c.lat.toFixed(5)},${c.lon.toFixed(5)}`;

async function refreshCameras(lat, lon) {
  lastRefreshLocation = { lat, lon };

  const elements = await queryNearbyTaggedNodes(lat, lon, SEARCH_RADIUS_METERS, 'highway', 'speed_camera');

  const found = elements.filter((el) => typeof el.lat === 'number' && typeof el.lon === 'number');
  // Sorgu başarısızsa (boş) bilinen noktalar silinmez; yenilemede uyarısı verilmiş nokta yeniden uyarmaz.
  const known = new Map(cachedCameras.map((c) => [cameraKey(c), c]));
  if (found.length > 0) {
    cachedCameras = found.map((el) => known.get(cameraKey(el)) ?? { lat: el.lat, lon: el.lon, alerted: false });
  } else {
    cachedCameras = cachedCameras.filter((c) => haversineDistanceKm(lat, lon, c.lat, c.lon) * 1000 <= SEARCH_RADIUS_METERS);
  }

  if (cachedCameras.length > 0) {
    logInfo('speed-camera-service', `${cachedCameras.length} sabit nokta bulundu`);
  }

  for (const listener of updateListeners) {
    listener(cachedCameras);
  }
}

/**
 * Önbellekteki noktalara olan mesafeyi kontrol eder; eşiğin altına
 * girildiğinde (ve daha önce uyarılmadıysa) sesli uyarı verir.
 * @param {number} lat
 * @param {number} lon
 */
function checkProximity({ latitude, longitude, headingDeg, speedKmh }) {
  for (const camera of cachedCameras) {
    const distanceMeters = haversineDistanceKm(latitude, longitude, camera.lat, camera.lon) * 1000;
    if (camera.alerted) {
      if (distanceMeters > REARM_DISTANCE_METERS) camera.alerted = false; // dönüş yolunda yeniden uyarsın
      continue;
    }
    if (distanceMeters > ALERT_DISTANCE_METERS || !(speedKmh > 5)) continue;
    // Geride kalan ya da yan yoldaki noktalar için uyarma.
    if (headingDeg != null && Math.abs(angleDiff(bearingDeg(latitude, longitude, camera.lat, camera.lon), headingDeg)) > 60) continue;

    camera.alerted = true;
    const rounded = Math.round(distanceMeters / 100) * 100;
    void speak(rounded >= 100 ? `${rounded} metre sonra hız denetim noktası.` : 'Hız denetim noktası.');
  }
}
