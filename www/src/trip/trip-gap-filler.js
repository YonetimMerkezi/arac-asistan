/**
 * trip-gap-filler.js
 * Konum alınamayan (uygulama arka plandaydı, tünel) uzun aralıkları kara yolu rotasıyla tamamlar: haritada kuş uçuşu
 * çizgi kalmaz, mesafe de yola göre düzelir. Eklenen noktalar "tahmini" işaretlenir ve haritada kesikli çizilir.
 */

import { getTripDetail, listTripsWithoutRoadCheck, saveRoadRoute } from '../data/trip-repository.js';
import { getDrivingRoute } from '../maps/route-service.js';
import { haversineDistanceKm } from './geo-utils.js';
import { logInfo, logWarn } from '../core/logger.js';

const GAP_MS = 20000;
const GAP_KM = 0.3;
/** Bir yolculukta en çok bu kadar (en uzun) boşluk için rota istenir. */
const MAX_GAPS = 10;
/** Eklenen noktaların aralığı (km). */
const SPACING_KM = 0.05;

/** @returns {{from: any, to: any, km: number, hours: number}[]} */
export function findGaps(points) {
  const gaps = [];
  for (let i = 1; i < points.length; i += 1) {
    const [from, to] = [points[i - 1], points[i]];
    const ms = to.recorded_at - from.recorded_at;
    const km = haversineDistanceKm(from.latitude, from.longitude, to.latitude, to.longitude);
    if (ms > GAP_MS && km > GAP_KM) gaps.push({ from, to, km, hours: ms / 3600000 });
  }
  return gaps.sort((a, b) => b.km - a.km).slice(0, MAX_GAPS);
}

/** Bulunan yol, geçen süreye ve düz mesafeye göre inandırıcı mı (molalı ya da başka yoldan gidilmiş olabilir). */
export function isPlausible(gap, routeKm) {
  const kmh = routeKm / gap.hours;
  return routeKm >= gap.km * 0.95 && routeKm <= gap.km * 2.5 + 1 && kmh <= 160;
}

/** Rota çizgisini ~50 m aralıklı, zamanı yola orantılı noktalara çevirir. */
export function routeToPoints(gap, coordinates) {
  const along = [0];
  for (let i = 1; i < coordinates.length; i += 1) {
    along.push(along[i - 1] + haversineDistanceKm(...coordinates[i - 1], ...coordinates[i]));
  }
  const total = along[along.length - 1];
  const speed = total / gap.hours;
  const points = [];
  let last = 0;
  for (let i = 1; i < coordinates.length - 1; i += 1) {
    if (along[i] - last < SPACING_KM) continue;
    last = along[i];
    points.push({
      latitude: coordinates[i][0],
      longitude: coordinates[i][1],
      speed_kmh: speed,
      recorded_at: Math.round(gap.from.recorded_at + (along[i] / total) * (gap.to.recorded_at - gap.from.recorded_at)),
    });
  }
  return points;
}

/**
 * @param {number} tripId
 * @returns {Promise<boolean>} Yolculuk değişti mi
 */
export async function completeTripRoute(tripId) {
  try {
    const { trip, points } = await getTripDetail(tripId);
    if (!trip || trip.road_checked) return false;
    const added = [];
    let extraKm = 0;
    for (const gap of findGaps(points)) {
      const route = (await getDrivingRoute(
        { lat: gap.from.latitude, lon: gap.from.longitude }, { lat: gap.to.latitude, lon: gap.to.longitude }, { fast: true, cache: false },
      ))?.[0];
      if (!route) return false; // internet yok: sonraki açılışta yeniden denenir
      if (!isPlausible(gap, route.distanceKm)) continue;
      added.push(...routeToPoints(gap, route.coordinates));
      extraKm += route.distanceKm - gap.km;
    }
    // Düz çizgi toplamı + yolun farkı; kayıttaki mesafe zaten daha uzunsa (OBD hızından) o korunur.
    let straight = 0;
    for (let i = 1; i < points.length; i += 1) {
      straight += haversineDistanceKm(points[i - 1].latitude, points[i - 1].longitude, points[i].latitude, points[i].longitude);
    }
    const distanceKm = added.length ? Math.max(trip.distance_km, Math.round((straight + extraKm) * 100) / 100) : trip.distance_km;
    await saveRoadRoute(trip, added, distanceKm);
    if (added.length) logInfo('trip-gap-filler', `Yolculuk ${tripId}: ${added.length} nokta yoldan tamamlandı, ${trip.distance_km} → ${distanceKm} km`);
    return added.length > 0;
  } catch (error) {
    logWarn('trip-gap-filler', 'Yolculuk rotası tamamlanamadı', error);
    return false;
  }
}

let running = false;

/** Henüz bakılmamış yolculukları sırayla tamamlar. @returns {Promise<boolean>} en az biri değişti mi */
export async function completeOldTrips() {
  if (running || !navigator.onLine) return false;
  running = true;
  let changed = false;
  try {
    for (const { id } of await listTripsWithoutRoadCheck()) changed = await completeTripRoute(id) || changed;
  } catch (error) {
    logWarn('trip-gap-filler', 'Eski yolculuklar taranamadı', error);
  } finally {
    running = false;
  }
  return changed;
}
