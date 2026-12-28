/**
 * gps-tracker.js
 * ---------------------------------------------------------------------------
 * Tek, paylaşılan GPS izleme kaynağı.
 *
 * Neden gerekli: Faz 4'te trip-recorder.js kendi Geolocation.watchPosition()
 * çağrısını açmıştı. Faz 5 ile navigasyon, hız sınırı uyarısı ve radar
 * yakınlık uyarısı da konuma ihtiyaç duyuyor. Her modülün kendi GPS izlemesini
 * açması hem pil tüketimini gereksiz artırır hem "kod tekrarından kaçınma"
 * ilkesine aykırı olur - bu yüzden GPS izleme BURAYA taşındı, diğer tüm
 * modüller (trip-recorder dahil) artık onPosition() ile abone olur.
 * ---------------------------------------------------------------------------
 */

import { Geolocation } from '@capacitor/geolocation';
import { onStateChange as onBluetoothStateChange } from '../bluetooth/bluetooth-manager.js';
import { haversineDistanceKm } from '../trip/geo-utils.js';
import { getLivePidValue } from './vehicle-live-data-store.js';
import { logError, logInfo, logWarn } from './logger.js';

/**
 * @typedef {Object} LivePosition
 * @property {number} latitude
 * @property {number} longitude
 * @property {number} speedKmh - 0 veya pozitif; GPS hız verisi yoksa 0.
 * @property {number|null} headingDeg - Pusula yönü (derece), yoksa null.
 * @property {'obd'|'gps'} [speedSource] - Hızın kaynağı: araç (OBD) ya da GPS.
 * @property {number} accuracy - Metre.
 * @property {number|null} altitude - Rakım (metre), cihaz/GPS sağlamıyorsa null.
 * @property {number} timestamp - Unix ms.
 */

/** @type {Set<(position: LivePosition) => void>} */
const listeners = new Set();

/** @type {string|null} Geolocation.watchPosition izleyici kimliği. */
let watchId = null;

/** @type {LivePosition|null} Son bilinen konum (yeni abone olan hemen okuyabilsin diye). */
let lastPosition = null;

/** @type {{lat: number, lon: number, timestamp: number}|null} Hız yedek hesabı için ÖNCEKİ ham okuma. */
let previousRawReading = null;

/** @type {(() => void)|null} */
let unsubscribeBluetooth = null;

/* ---- Kararlılık: bekçi (watchdog) + hatalı konum süzgeci ---- */

/** Bu süre (ms) hiç konum gelmezse izleme yeniden kurulur (konum servisi kapanıp açıldı, sağlayıcı takıldı...). */
const NO_FIX_RESTART_MS = 8000;
/** Art arda yeniden kurulumlarda bekleme bu sınıra kadar uzar (kapalı alanda sürekli yeniden kurulmasın). */
const NO_FIX_RESTART_MAX_MS = 30000;
/** Doğruluğu bundan iyi (m) konum "iyi" sayılır. */
const GOOD_ACCURACY_M = 35;
/** Yakın zamanda iyi konum varken doğruluğu bundan kötü (m) ağ/baz istasyonu konumu atılır (araç zıplamasın). */
const MAX_ACCURACY_WITH_GOOD_FIX_M = 80;
/** İki konum arası bu hızdan (km/s) fazlasını gerektiren sıçrama hatalı sayılır. */
const TELEPORT_KMH = 260;

/** Son ham konum geri çağrısı (kabul edilmese de): bekçi bununla "konum akıyor mu" anlar. */
let lastCallbackAt = 0;
/** Son iyi doğruluklu konumun zamanı. */
let lastGoodFixAt = 0;
/** Son kabul edilen konumun cihaz zaman damgası (eski/tekrar konumları elemek için). */
let lastAcceptedRawTimestamp = 0;
/** Art arda atılan konum sayısı: süzgeç yanılıyorsa (gerçekten yer değişti) kilitlenmesin. */
let rejectedInRow = 0;
let watchStartedAt = 0;
let restartCount = 0;
let restartBusy = false;
/** @type {ReturnType<typeof setInterval>|null} */
let watchdogTimer = null;

const WATCH_OPTIONS = {
  enableHighAccuracy: true,
  // Android'de `timeout` konum İSTEK ARALIĞIDIR (bkz. scripts/patch-geolocation.js: eklenti aralığı
  // sabit 10 sn'ye kilitliyordu, bu değere bağlandı); `minimumUpdateInterval` en sık teslim aralığıdır.
  timeout: 1000,
  minimumUpdateInterval: 500,
};

/** watchPosition'ı başlatır (izin daha önce alınmış olmalı). */
async function startWatch() {
  watchId = await Geolocation.watchPosition(WATCH_OPTIONS, (position, error) => {
    if (error) {
      logWarn('gps-tracker', 'GPS okuma hatası', error);
      return;
    }
    if (position) handlePosition(position);
  });
  watchStartedAt = Date.now();
}

/** İzlemeyi kapatıp yeniden kurar (aynı anda tek kurulum). */
async function restartWatch(reason) {
  if (restartBusy) return;
  restartBusy = true;
  restartCount += 1;
  logWarn('gps-tracker', `GPS izleme yeniden kuruluyor: ${reason} (#${restartCount})`);
  try {
    if (watchId !== null) await Geolocation.clearWatch({ id: watchId }).catch(() => {});
    watchId = null;
    await startWatch();
  } catch (error) {
    logWarn('gps-tracker', 'GPS izleme yeniden kurulamadı; bekçi tekrar deneyecek', error);
    watchStartedAt = Date.now();
  } finally {
    restartBusy = false;
  }
}

/** Bekçi: ekran açıkken konum akışı durursa izlemeyi yeniden kurar. */
function startWatchdog() {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => {
    if (watchId === null && !restartBusy && watchStartedAt === 0) return; // hiç başlatılmadı (izin yok)
    if (document.visibilityState !== 'visible') return;
    const limit = Math.min(NO_FIX_RESTART_MAX_MS, NO_FIX_RESTART_MS * 2 ** Math.min(restartCount, 2));
    const silentFor = Date.now() - Math.max(lastCallbackAt, watchStartedAt);
    if (silentFor > limit) void restartWatch(`${Math.round(silentFor / 1000)} sn konum gelmedi`);
  }, 3000);
  // Uygulama öne gelince eklenti izlemeyi kendisi yeniden açar: bekçi hemen "sessiz" saymasın.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') watchStartedAt = Date.now();
  });
}

/**
 * GPS izleyicisini başlatır: Bluetooth bağlantı durumuna abone olur, araç
 * bağlandığında (motor çalıştığında) otomatik izlemeye başlar. trip-recorder.js,
 * speed-warning.js gibi modüller GPS'i kendileri AÇMAZ - yalnızca onPosition()
 * ile abone olur. Uygulama açılışında bir kez çağrılmalıdır.
 *
 * DÜZELTME: Önceden izin isteme SADECE Bluetooth bağlantısı kurulunca
 * tetikleniyordu - bu yüzden ELM327'ye hiç bağlanmamış bir kullanıcı Harita
 * ekranını açsa bile konum izni hiç istenmiyordu. Artık navigation-view.js
 * gibi konuma ihtiyaç duyan ekranlar ensureGpsTracking()'i DOĞRUDAN, araç
 * bağlantısından bağımsız olarak çağırabiliyor.
 */
export function initGpsTracker() {
  if (unsubscribeBluetooth) return; // zaten başlatılmış

  unsubscribeBluetooth = onBluetoothStateChange((state) => {
    if (state.status === 'connected') {
      void ensureGpsTracking();
    }
    // NOT: Bağlantı kesilince İZLEME DURDURULMUYOR - kullanıcı hâlâ Harita
    // ekranında olabilir. GPS yalnızca uygulama kapanınca durur.
  });

  logInfo('gps-tracker', 'GPS izleyici başlatıldı');
}

/**
 * GPS izlemeyi başlatır (izin gerekiyorsa ister). Zaten izleniyorsa hiçbir
 * şey yapmaz (idempotent) - hem Bluetooth bağlantısı hem navigation-view.js
 * gibi ekranlar güvenle çağırabilir.
 * @returns {Promise<boolean>} İzin verilip verilmediği / izleme başlayıp başlamadığı.
 */
export async function ensureGpsTracking() {
  if (watchId !== null || restartBusy) return true; // zaten izleniyor

  try {
    const permission = await Geolocation.requestPermissions();
    logInfo('gps-tracker', 'Konum izni sonucu', permission);

    const granted = permission.location === 'granted' || permission.coarseLocation === 'granted';
    if (!granted) {
      logWarn('gps-tracker', 'Konum izni verilmedi');
      return false;
    }

    // Anında konum: tam GPS kilidini beklemeden, önbellekteki/ağ tabanlı son konumu hemen al (haritanın
    // açılışta "Konum alınıyor…"da beklemesini önler). Daha sonra gelen hassas konumlar bunun üzerine yazar.
    if (!lastPosition) {
      Geolocation.getCurrentPosition({ enableHighAccuracy: false, maximumAge: 120000, timeout: 4000 })
        .then((position) => { if (!lastPosition && position) handlePosition(position); })
        .catch(() => { /* kilit gelince watchPosition devralır */ });
    }

    if (watchId !== null || restartBusy) return true; // izin beklenirken başka bir çağrı başlatmış olabilir
    await startWatch();
    startWatchdog();

    logInfo('gps-tracker', 'GPS izleme başladı');
    return true;
  } catch (error) {
    logError('gps-tracker', 'GPS izleme başlatılamadı', error);
    return false;
  }
}

/**
 * Konum güncellemelerine abone olur. Zaten bilinen bir konum varsa hemen
 * (bir sonraki mikro-görevde) iletilir.
 * @param {(position: LivePosition) => void} callback
 * @returns {() => void} Aboneliği iptal eden fonksiyon.
 */
export function onPosition(callback) {
  listeners.add(callback);
  if (lastPosition) {
    queueMicrotask(() => callback(lastPosition));
  }
  return () => listeners.delete(callback);
}

const LAST_FIX_KEY = 'sda.lastfix';
let lastStoredAt = 0;

/**
 * Önceki oturumdan kalan son konum (harita açılışta hemen oraya açılsın diye). GÜNCEL DEĞİLDİR; rota başlangıcı
 * gibi doğruluk gerektiren yerlerde kullanılmamalı.
 * @returns {{lat:number, lon:number, at:number}|null}
 */
export function getStoredPosition() {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_FIX_KEY) || 'null');
    return v && Number.isFinite(v.lat) && Number.isFinite(v.lon) ? v : null;
  } catch {
    return null;
  }
}

/**
 * En son bilinen konumu döndürür (abone olmadan tek seferlik okuma için).
 * @returns {LivePosition|null}
 */
export function getLastPosition() {
  return lastPosition;
}

/** GPS kalitesi tanısı: her ~30 sn'de ortalama/en uzun aralık, teslim gecikmesi ve doğruluk günlüğe yazılır. */
const gpsStats = { n: 0, last: 0, sumGap: 0, maxGap: 0, sumLat: 0, sumAcc: 0, since: 0 };
function recordGpsStats(now, latencyMs, accuracy) {
  if (gpsStats.last) {
    const gap = now - gpsStats.last;
    gpsStats.sumGap += gap;
    gpsStats.maxGap = Math.max(gpsStats.maxGap, gap);
  }
  gpsStats.last = now;
  gpsStats.n += 1;
  gpsStats.sumLat += latencyMs;
  gpsStats.sumAcc += Number(accuracy) || 0;
  if (!gpsStats.since) gpsStats.since = now;
  if (now - gpsStats.since >= 30000 && gpsStats.n > 2) {
    const n = gpsStats.n;
    logInfo('gps-tracker', `GPS tanı: ${n} konum / 30 sn, ort. aralık ${(gpsStats.sumGap / (n - 1) / 1000).toFixed(2)} sn, en uzun ${(gpsStats.maxGap / 1000).toFixed(1)} sn, ort. teslim gecikmesi ${(gpsStats.sumLat / n / 1000).toFixed(2)} sn, ort. doğruluk ${(gpsStats.sumAcc / n).toFixed(0)} m`);
    Object.assign(gpsStats, { n: 0, sumGap: 0, maxGap: 0, sumLat: 0, sumAcc: 0, since: now });
  }
}

/**
 * @param {import('@capacitor/geolocation').Position} position
 */
/**
 * Konumun kabul edilip edilmeyeceğine karar verir. Atılanlar: aynı/eski zaman damgalı tekrar konumlar, iyi
 * GPS konumu varken gelen kaba ağ konumları ve fiziksel olarak imkânsız sıçramalar. Süzgeç art arda 3 kez
 * reddederse (gerçekten yer değişmiş olabilir: tünel çıkışı vb.) bir sonrakini kabul eder.
 * @returns {string|null} Atılma nedeni; kabul edilirse null.
 */
function rejectReason(latitude, longitude, accuracy, rawTimestamp, fixTime, now) {
  if (Number.isFinite(rawTimestamp) && lastAcceptedRawTimestamp && rawTimestamp <= lastAcceptedRawTimestamp) return 'tekrar/eski konum';
  if (rejectedInRow >= 3) return null;
  const acc = Number(accuracy) || 999;
  const haveRecentGood = now - lastGoodFixAt < 15000;
  if (haveRecentGood && acc > MAX_ACCURACY_WITH_GOOD_FIX_M) return `kaba konum (±${Math.round(acc)} m)`;
  if (lastPosition && haveRecentGood) {
    // Süre, cihazın ölçüm zaman damgalarından (önbellekteki eski konumdan sonra gelen ilk taze konum sıçrama sayılmasın).
    const prevT = lastAcceptedRawTimestamp || lastPosition.fixTime || lastPosition.timestamp;
    const curT = Number.isFinite(rawTimestamp) ? rawTimestamp : fixTime;
    const dt = Math.max(0.5, (curT - prevT) / 1000);
    const meters = haversineDistanceKm(lastPosition.latitude, lastPosition.longitude, latitude, longitude) * 1000;
    const slack = acc + (Number(lastPosition.accuracy) || 0) + 30;
    if (meters > slack && (meters / dt) * 3.6 > TELEPORT_KMH) return `sıçrama (${Math.round(meters)} m / ${dt.toFixed(1)} sn)`;
  }
  return null;
}

function handlePosition(position) {
  const { latitude, longitude, speed, heading, accuracy, altitude } = position.coords;
  const now = Date.now();
  lastCallbackAt = now;
  restartCount = 0;
  // Konumun GERÇEKTE ölçüldüğü an (GPS zaman damgası). Teslim gecikmesi araç tahmininde telafi edilir.
  const rawFixTime = Number(position.timestamp);
  const fixTime = Number.isFinite(rawFixTime) && rawFixTime <= now + 500 && now - rawFixTime <= 6000 ? rawFixTime : now;

  const reason = rejectReason(latitude, longitude, accuracy, rawFixTime, fixTime, now);
  if (reason) {
    if (reason !== 'tekrar/eski konum') {
      rejectedInRow += 1;
      if (rejectedInRow === 1 || rejectedInRow % 10 === 0) logInfo('gps-tracker', `Konum atıldı: ${reason}`);
    }
    return;
  }
  rejectedInRow = 0;
  // İleri tarihli (saat kayması) bir zaman damgası sonraki tüm konumları "eski" saydırmasın.
  if (Number.isFinite(rawFixTime)) lastAcceptedRawTimestamp = Math.min(rawFixTime, now + 1000);
  if ((Number(accuracy) || 999) <= GOOD_ACCURACY_M) lastGoodFixAt = now;
  recordGpsStats(now, now - fixTime, accuracy);

  // DÜZELTME: Bazı cihazlarda/GPS çiplerinde native `coords.speed` alanı
  // GÜVENİLİR DOLMUYOR - araç hareket halindeyken bile sürekli null/0
  // gelebiliyor ("anlık hız hep 0" şikayetinin sebebi). Native hız
  // yoksa/0 ise, ÖNCEKİ okumaya göre kat edilen mesafe/geçen süreden
  // KENDİMİZ hesaplıyoruz - GPS'in kendi hız alanı kadar hassas olmasa da,
  // gerçek hareketi "hep 0" göstermekten çok daha doğrudur.
  let speedKmh = speed && speed > 0 ? speed * 3.6 : 0;

  if (speedKmh === 0 && previousRawReading) {
    const elapsedSeconds = (fixTime - previousRawReading.timestamp) / 1000;
    // Çok kısa aralıklarda (GPS gürültüsü) ya da çok uzun aralıklarda
    // (durup kalkma, uygulama arka plandaydı vb.) hesaplama güvenilmez -
    // makul bir pencerede (1-15 sn) hesaplanır.
    if (elapsedSeconds >= 1 && elapsedSeconds <= 15) {
      const distanceKm = haversineDistanceKm(previousRawReading.lat, previousRawReading.lon, latitude, longitude);
      const calculatedKmh = (distanceKm / elapsedSeconds) * 3600;
      // GPS "sıçraması" (aynı yerde dururken küçük konum gürültüsü) çok
      // düşük hızları abartmasın diye bir eşik uygulanır.
      if (calculatedKmh > 3) speedKmh = calculatedKmh;
    }
  }

  // Araç OBD'ye bağlıysa ve hız (PID 0D) taze okunuyorsa GERÇEK araç hızı esas alınır: GPS hızı gecikmeli
  // ya da (konumdan türetilince) sıçramalı olabilir ve hız uyarısını yanlış tetikler.
  const obdSpeed = getLivePidValue('0D');
  let speedSource = 'gps';
  if (obdSpeed && Number.isFinite(obdSpeed.value) && obdSpeed.value >= 0) {
    speedKmh = obdSpeed.value;
    speedSource = 'obd';
  }

  if (now - lastStoredAt > 5000) {
    lastStoredAt = now;
    try { localStorage.setItem(LAST_FIX_KEY, JSON.stringify({ lat: latitude, lon: longitude, at: now })); } catch { /* önemsiz */ }
  }

  previousRawReading = { lat: latitude, lon: longitude, timestamp: fixTime };

  lastPosition = {
    latitude,
    longitude,
    speedKmh,
    speedSource,
    headingDeg: typeof heading === 'number' && !Number.isNaN(heading) ? heading : null,
    accuracy,
    altitude: typeof altitude === 'number' && !Number.isNaN(altitude) ? altitude : null,
    timestamp: now,
    fixTime,
    // Cihazın ölçüm anı: konumlar gecikip toplu gelse bile yol hesabı doğru kalsın.
    measuredAt: Number.isFinite(rawFixTime) ? Math.min(rawFixTime, now) : now,
  };

  for (const listener of listeners) {
    listener(lastPosition);
  }
}
