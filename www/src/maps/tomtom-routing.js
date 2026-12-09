/**
 * tomtom-routing.js
 * ---------------------------------------------------------------------------
 * TomTom Routing API: trafik farkındalıklı rota + yol verisi (hız limiti, şerit bilgisi, trafik yoğunluğu,
 * yol adlı manevralar). Anahtar yoksa/başarısızsa null döner; çağıran OSRM'e düşer. Sonuç, uygulamanın
 * rota biçimiyle uyumludur ve ek alanlar taşır: limits, lanes, traffic, trafficDelayMin.
 * ---------------------------------------------------------------------------
 */

import { logWarn } from '../core/logger.js';
import { getTomTomKey, hasTomTom, countRequest } from './tomtom-places.js';

const TIMEOUT_MS = 8000;

/** TomTom manevra kodu -> Türkçe kısa talimat (null = seslendirme/gösterim yok). */
const MANEUVERS = {
  DEPART: 'Yola çıkın',
  ARRIVE: 'Hedefe ulaştınız',
  ARRIVE_LEFT: 'Hedefe ulaştınız',
  ARRIVE_RIGHT: 'Hedefe ulaştınız',
  STRAIGHT: 'Düz devam edin',
  TURN_LEFT: 'Sola dönün',
  TURN_RIGHT: 'Sağa dönün',
  SHARP_LEFT: 'Keskin sola dönün',
  SHARP_RIGHT: 'Keskin sağa dönün',
  BEAR_LEFT: 'Hafif sola dönün',
  BEAR_RIGHT: 'Hafif sağa dönün',
  KEEP_LEFT: 'Hafif sola ayrımda ilerleyin',
  KEEP_RIGHT: 'Hafif sağa ayrımda ilerleyin',
  MAKE_UTURN: 'U dönüşü yapıp geri dönün',
  TRY_MAKE_UTURN: 'U dönüşü yapıp geri dönün',
  ENTER_MOTORWAY: 'Otoyola girin',
  ENTER_FREEWAY: 'Otoyola girin',
  ENTER_HIGHWAY: 'Ana yola girin',
  TAKE_EXIT: 'Çıkıştan çıkın',
  MOTORWAY_EXIT_LEFT: 'Soldaki çıkıştan çıkın',
  MOTORWAY_EXIT_RIGHT: 'Sağdaki çıkıştan çıkın',
  ENTRANCE_RAMP: 'Rampaya girin',
  ROUNDABOUT_CROSS: 'Kavşağa girin',
  ROUNDABOUT_RIGHT: 'Kavşağa girin',
  ROUNDABOUT_LEFT: 'Kavşağa girin',
  ROUNDABOUT_BACK: 'Kavşağa girin',
  TAKE_FERRY: 'Vapura binin',
  WAYPOINT_REACHED: 'Durağa ulaştınız',
  WAYPOINT_LEFT: 'Durağa ulaştınız',
  WAYPOINT_RIGHT: 'Durağa ulaştınız',
};

function parseRoute(route, passFlags = []) {
  const points = (route.legs ?? []).flatMap((leg) => leg.points ?? []);
  if (points.length < 2) return null;
  const coordinates = points.map((p) => [p.latitude, p.longitude]);

  const instr = route.guidance?.instructions ?? [];
  const steps = [];
  let wp = 0;
  instr.forEach((i, k) => {
    let text = MANEUVERS[i.maneuver];
    if (!text) return;
    if (i.maneuver.startsWith('WAYPOINT')) { if (passFlags[wp++]) return; } // "üzerinden geç" noktasında talimat yok
    if (i.maneuver.startsWith('ROUNDABOUT') && i.roundaboutExitNumber) text = `Kavşakta ${i.roundaboutExitNumber}. çıkıştan çıkın`;
    const next = instr[k + 1];
    steps.push({
      instruction: text,
      distanceMeters: next ? Math.max(0, next.routeOffsetInMeters - i.routeOffsetInMeters) : 0,
      name: i.street || i.roadNumbers?.[0] || '',
      exit: i.exitNumber ?? null,
      location: [i.point.latitude, i.point.longitude],
    });
  });

  const sections = route.sections ?? [];
  const pick = (type) => sections.filter((s) => s.sectionType === type);
  return {
    coordinates,
    distanceKm: route.summary.lengthInMeters / 1000,
    durationMinutes: route.summary.travelTimeInSeconds / 60,
    steps,
    trafficDelayMin: (route.summary.trafficDelayInSeconds ?? 0) / 60,
    limits: pick('SPEED_LIMIT').map((s) => ({ from: s.startPointIndex, to: s.endPointIndex, kmh: s.maxSpeedLimitInKmh })).filter((s) => Number.isFinite(s.kmh)),
    lanes: pick('LANES').map((s) => ({ from: s.startPointIndex, to: s.endPointIndex, lanes: s.lanes ?? [] })).filter((s) => s.lanes.length),
    traffic: pick('TRAFFIC').map((s) => ({ from: s.startPointIndex, to: s.endPointIndex, mag: s.magnitudeOfDelay ?? 1, delaySec: s.delayInSeconds ?? 0, kind: s.simpleCategory ?? 'JAM' })),
    source: 'tomtom',
  };
}

/**
 * @param {{lat:number, lon:number}} from
 * @param {{lat:number, lon:number}} to
 * @param {{alternatives?: boolean, heading?: number|null}} [options]
 * @returns {Promise<Array|null>} rota listesi (en hızlı önce) veya null
 */
export async function tomtomRoutes(from, to, { alternatives = true, via = [], optimize = false, routeType = 'fastest', pass = [], heading = null } = {}) {
  if (!hasTomTom() || !countRequest()) return null;
  const params = new URLSearchParams({
    key: getTomTomKey(),
    traffic: 'true',
    travelMode: 'car',
    routeType,
    instructionsType: 'coded',
    language: 'tr-TR',
    maxAlternatives: alternatives && !via.length ? '2' : '0',
    routeRepresentation: 'polyline',
  });
  if (optimize && via.length > 1) params.set('computeBestOrder', 'true');
  // Aracın gidiş yönü: rota aracın baktığı yönden başlar (bölünmüş yolda karşı şeritten başlamaz).
  if (Number.isFinite(heading)) params.set('vehicleHeading', String(Math.round(((heading % 360) + 360) % 360) % 360));
  ['speedLimit', 'lanes', 'traffic'].forEach((t) => params.append('sectionType', t));
  const pts = [from, ...via, to].map((p) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`).join(':');
  const url = `https://api.tomtom.com/routing/1/calculateRoute/${pts}/json?${params}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const flags = optimize ? [] : pass;
    const routes = (data.routes ?? []).map((r) => parseRoute(r, flags)).filter(Boolean);
    if (!routes.length) return null;
    // Durak sırası optimize edildiyse: yeni sıradaki durakların, verilen listedeki indeksleri.
    if (Array.isArray(data.optimizedWaypoints) && data.optimizedWaypoints.length) {
      routes.optimizedOrder = [...data.optimizedWaypoints].sort((a, b) => a.optimizedIndex - b.optimizedIndex).map((w) => w.providedIndex);
    }
    return routes;
  } catch (error) {
    logWarn('tomtom-routing', 'TomTom rotası alınamadı; OSRM kullanılacak', error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
