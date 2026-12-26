/**
 * google-routes.js
 * ---------------------------------------------------------------------------
 * Google Routes API (computeRoutes): Google Haritalar'ın kullandığı yol ağı ve canlı trafikle rota.
 * Türkiye'de yeni açılan yollar/kavşaklar en hızlı burada görünür. Anahtar, Google yer aramasında girilen
 * AYNI anahtardır (Ayarlar > Uygulama); Google Cloud'da "Routes API" etkin olmalıdır.
 *
 * Ücret güvenliği (Google aylık ücretsiz sınırları): trafikli rota (Pro) ayda 5.000, trafiksiz (Essentials)
 * ayda 10.000 istek. Uygulama trafikli rotayı 4.500'de, trafiksizi 9.000'de keser; sınır dolunca ya da
 * anahtarda Routes API kapalıysa null döner ve çağıran (route-service.js) TomTom / OSRM'e geçer.
 *
 * Rota yalnızca hedef seçilince ve rotadan çıkılınca istenir. Kartsız "demo" anahtarın günlük hakkı 100 istektir: trafikli
 * istek reddedilirse trafiksizi denenir, hak dolarsa (429) bir saat Google'a sorulmaz.
 *
 * Sonuç, uygulamanın rota biçimindedir: coordinates [lat,lon][], distanceKm, durationMinutes, steps
 * ({instruction, distanceMeters, name, exit, location}), trafficDelayMin, traffic ({from,to,mag}), source.
 * ---------------------------------------------------------------------------
 */

import { getGooglePlacesKey, hasGooglePlaces } from './google-places.js';
import { logInfo, logWarn } from '../core/logger.js';

const ENDPOINT = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const TIMEOUT_MS = 8000;
const USAGE_KEY = 'sda.googleRoutesUsage';
const DISABLED_KEY = 'sda.googleRoutesDisabledUntil';
const QUOTA_KEY = 'sda.googleRoutesQuotaUntil';
/** Anahtar trafikli rotayı reddetti: anahtar değişene dek trafiksiz istenir. */
const PLAIN_KEY = 'sda.googleRoutesPlain';
export const GOOGLE_ROUTES_PRO_LIMIT = 4500;
export const GOOGLE_ROUTES_BASIC_LIMIT = 9000;

const FIELD_MASK = [
  'routes.distanceMeters',
  'routes.duration',
  'routes.staticDuration',
  'routes.polyline.encodedPolyline',
  'routes.legs.steps.distanceMeters',
  'routes.legs.steps.startLocation',
  'routes.legs.steps.navigationInstruction',
  'routes.legs.endLocation',
  'routes.optimizedIntermediateWaypointIndex',
].join(',');

function readUsage() {
  const month = new Date().toISOString().slice(0, 7);
  try {
    const v = JSON.parse(localStorage.getItem(USAGE_KEY) || 'null');
    if (v && v.month === month) return v;
  } catch { /* bozuk kayıt */ }
  return { month, pro: 0, basic: 0 };
}

/** Bu ayki istek sayıları (Ayarlar'da gösterilir). */
export const getGoogleRoutesUsage = () => readUsage();

function count(kind) {
  const u = readUsage();
  u[kind] += 1;
  try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch { /* önemsiz */ }
}

const stored = (key) => { try { return Number(localStorage.getItem(key) || 0); } catch { return 0; } };
const remember = (key, value) => { try { localStorage.setItem(key, String(value)); } catch { /* önemsiz */ } };

/** Anahtarda Routes API kapalıysa bir süre denenmez (her rotada boşuna 1 sn kaybedilmesin). */
export function getGoogleRoutesProblem() {
  if (Date.now() < stored(QUOTA_KEY)) return 'Google rota hakkı doldu; şimdilik rotalar diğer kaynaklardan geliyor.';
  return Date.now() < stored(DISABLED_KEY) ? 'Routes API bu anahtarda etkin değil (Google Cloud > API\'ler > Routes API).' : null;
}

export const hasGoogleRoutes = () => hasGooglePlaces() && !getGoogleRoutesProblem();

/** Anahtar değişince "kapalı" işareti temizlenir (kullanıcı API'yi etkinleştirmiş olabilir). */
export function resetGoogleRoutesProblem() {
  try { [DISABLED_KEY, QUOTA_KEY, PLAIN_KEY].forEach((key) => localStorage.removeItem(key)); } catch { /* önemsiz */ }
}

/** Google kodlu çoklu çizgi (polyline, hassasiyet 1e5) -> [lat, lon][] */
export function decodePolyline(encoded) {
  const out = [];
  let index = 0;
  let lat = 0;
  let lon = 0;
  const str = String(encoded ?? '');
  while (index < str.length) {
    for (const axis of [0, 1]) {
      let result = 0;
      let shift = 0;
      let b;
      do {
        b = str.charCodeAt(index++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20 && index < str.length);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 0) lat += delta; else lon += delta;
    }
    out.push([lat / 1e5, lon / 1e5]);
  }
  return out;
}

const seconds = (d) => (typeof d === 'string' ? parseFloat(d) : Number(d)) || 0;

/** Google manevrası -> kısa Türkçe sesli talimat (ok simgesi bu metinden seçilir). null: talimat yok. */
const MANEUVERS = {
  DEPART: 'Yola çıkın',
  TURN_LEFT: 'Sola dönün',
  TURN_RIGHT: 'Sağa dönün',
  TURN_SLIGHT_LEFT: 'Hafif sola dönün',
  TURN_SLIGHT_RIGHT: 'Hafif sağa dönün',
  TURN_SHARP_LEFT: 'Keskin sola dönün',
  TURN_SHARP_RIGHT: 'Keskin sağa dönün',
  UTURN_LEFT: 'U dönüşü yapın',
  UTURN_RIGHT: 'U dönüşü yapın',
  STRAIGHT: 'Düz devam edin',
  RAMP_LEFT: 'Hafif sola, rampaya girin',
  RAMP_RIGHT: 'Hafif sağa, rampaya girin',
  MERGE: 'Yola katılın',
  FORK_LEFT: 'Ayrımda hafif sola devam edin',
  FORK_RIGHT: 'Ayrımda hafif sağa devam edin',
  FERRY: 'Vapura binin',
  FERRY_TRAIN: 'Feribota binin',
  ROUNDABOUT_LEFT: 'Kavşağa girin',
  ROUNDABOUT_RIGHT: 'Kavşağa girin',
  DESTINATION: 'Hedefe ulaştınız',
};

/** Tek bir Google rota nesnesini uygulama biçimine çevirir. */
export function parseGoogleRoute(route, { passFlags = [], destination = null } = {}) {
  const coordinates = decodePolyline(route?.polyline?.encodedPolyline);
  if (coordinates.length < 2) return null;
  const legs = route.legs ?? [];
  const steps = [];
  legs.forEach((leg, li) => {
    (leg.steps ?? []).forEach((s, si) => {
      const ni = s.navigationInstruction ?? {};
      const full = String(ni.instructions ?? '').replace(/\s+/g, ' ').trim();
      let text = MANEUVERS[ni.maneuver] ?? null;
      if (!text) return; // NAME_CHANGE / belirsiz: gerçek manevra değil, talimat ve anons yok
      if (li > 0 && si === 0 && ni.maneuver === 'DEPART') return; // ara duraktan "yola çıkın" tekrarlanmaz
      if (ni.maneuver?.startsWith('ROUNDABOUT')) {
        const exit = /(\d+)\s*\.?\s*çıkış/i.exec(full);
        if (exit) text = `Kavşakta ${exit[1]}. çıkıştan çıkın`;
      }
      const ll = s.startLocation?.latLng;
      if (!ll || !Number.isFinite(ll.latitude)) return;
      steps.push({
        instruction: text,
        distanceMeters: Number(s.distanceMeters) || 0,
        name: full && full.toLocaleLowerCase('tr-TR') !== text.toLocaleLowerCase('tr-TR') ? full : '',
        exit: null,
        location: [ll.latitude, ll.longitude],
      });
    });
    const end = leg.endLocation?.latLng;
    const last = li === legs.length - 1;
    if (end && Number.isFinite(end.latitude) && !(last && steps.at(-1)?.instruction === 'Hedefe ulaştınız')) {
      if (last) steps.push({ instruction: 'Hedefe ulaştınız', distanceMeters: 0, name: '', exit: null, location: [end.latitude, end.longitude] });
      else if (!passFlags[li]) steps.push({ instruction: 'Durağa ulaştınız', distanceMeters: 0, name: '', exit: null, location: [end.latitude, end.longitude] });
    }
  });
  if (!steps.length && destination) steps.push({ instruction: 'Hedefe ulaştınız', distanceMeters: 0, name: '', exit: null, location: [destination.lat, destination.lon] });

  const duration = seconds(route.duration);
  const staticDuration = seconds(route.staticDuration) || duration;
  const traffic = (route.travelAdvisory?.speedReadingIntervals ?? [])
    .filter((iv) => iv.speed === 'SLOW' || iv.speed === 'TRAFFIC_JAM')
    .map((iv) => ({ from: iv.startPolylinePointIndex ?? 0, to: iv.endPolylinePointIndex ?? 0, mag: iv.speed === 'TRAFFIC_JAM' ? 3 : 2, delaySec: 0, kind: iv.speed }))
    .filter((t) => t.to > t.from);
  return {
    coordinates,
    distanceKm: (Number(route.distanceMeters) || 0) / 1000,
    durationMinutes: duration / 60,
    steps,
    trafficDelayMin: Math.max(0, duration - staticDuration) / 60,
    traffic,
    limits: [],
    lanes: [],
    source: 'google',
  };
}

const waypoint = (p, extra = {}) => ({ location: { latLng: { latitude: p.lat, longitude: p.lon }, ...extra.location }, ...extra.waypoint });

/**
 * @param {{lat:number, lon:number}} from
 * @param {{lat:number, lon:number}} to
 * @param {{alternatives?: boolean, via?: {lat:number, lon:number}[], pass?: boolean[], optimize?: boolean, heading?: number|null}} [options]
 *   heading: aracın gidiş yönü (derece). Verilirse rota aracın baktığı yönden başlar (bölünmüş yolda ters şeride
 *   rota çizip "U dönüşü yapın" denmez).
 * @returns {Promise<Array|null>} rotalar (önerilen önce) ya da null
 */
export async function googleRoutes(from, to, { alternatives = true, via = [], pass = [], optimize = false, heading = null } = {}) {
  if (!hasGoogleRoutes()) return null;
  const u = readUsage();
  const traffic = u.pro < GOOGLE_ROUTES_PRO_LIMIT && !stored(PLAIN_KEY);
  if (!traffic && u.basic >= GOOGLE_ROUTES_BASIC_LIMIT) return null;

  const originExtra = Number.isFinite(heading) ? { location: { heading: Math.round(((heading % 360) + 360) % 360) } } : {};
  const canOptimize = optimize && via.length > 1 && !pass.some(Boolean);
  const body = {
    origin: waypoint(from, originExtra),
    destination: waypoint(to),
    travelMode: 'DRIVE',
    routingPreference: traffic ? 'TRAFFIC_AWARE' : 'TRAFFIC_UNAWARE',
    computeAlternativeRoutes: alternatives && !via.length,
    languageCode: 'tr-TR',
    regionCode: 'TR',
    units: 'METRIC',
    polylineQuality: 'HIGH_QUALITY',
  };
  if (via.length) body.intermediates = via.map((p, i) => waypoint(p, { waypoint: { via: Boolean(pass[i]) } }));
  if (canOptimize) body.optimizeWaypointOrder = true;
  if (traffic) body.extraComputations = ['TRAFFIC_ON_POLYLINE'];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    count(traffic ? 'pro' : 'basic');
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': getGooglePlacesKey(), 'X-Goog-FieldMask': traffic ? `${FIELD_MASK},routes.travelAdvisory.speedReadingIntervals` : FIELD_MASK },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.json())?.error?.message ?? ''; } catch { /* gövde yok */ }
      if (response.status === 429) remember(QUOTA_KEY, Date.now() + 3600 * 1000);
      else if (traffic && (response.status === 403 || response.status === 400)) {
        logWarn('google-routes', `Trafikli rota reddedildi, trafiksiz deneniyor: HTTP ${response.status} ${detail}`);
        remember(PLAIN_KEY, 1);
        return await googleRoutes(from, to, { alternatives, via, pass, optimize, heading });
      } else if (response.status === 403 || /not been used|disabled|not enabled|API_KEY_SERVICE_BLOCKED/i.test(detail)) {
        remember(DISABLED_KEY, Date.now() + 6 * 3600 * 1000);
        remember(PLAIN_KEY, ''); // sorun trafikte değilmiş; API açılınca trafikli yeniden denensin
        logWarn('google-routes', `Routes API kullanılamıyor (6 saat denenmeyecek): HTTP ${response.status} ${detail}`);
      }
      throw new Error(`HTTP ${response.status} ${detail}`.trim());
    }
    const data = await response.json();
    const flags = canOptimize ? [] : pass;
    const routes = (data.routes ?? []).map((r) => parseGoogleRoute(r, { passFlags: flags, destination: to })).filter(Boolean);
    if (!routes.length) return null;
    const order = data.routes?.[0]?.optimizedIntermediateWaypointIndex;
    if (canOptimize && Array.isArray(order) && order.length === via.length) routes.optimizedOrder = order;
    logInfo('google-routes', `Google rotası: ${routes.length} seçenek, ${routes[0].distanceKm.toFixed(1)} km${traffic ? ' (trafikli)' : ''}`);
    return routes;
  } catch (error) {
    logWarn('google-routes', 'Google rotası alınamadı; diğer kaynaklara geçiliyor', error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
