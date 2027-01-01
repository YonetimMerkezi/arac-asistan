/**
 * trip-repository.js
 * ---------------------------------------------------------------------------
 * Yolculuk (trip) verisi için veri erişim katmanı.
 * ---------------------------------------------------------------------------
 */

import { getDb } from './database.js';
import { logError } from '../core/logger.js';

/**
 * @typedef {Object} Trip
 * @property {number} id
 * @property {number} start_time
 * @property {number|null} end_time
 * @property {number} distance_km
 * @property {number} avg_speed_kmh
 * @property {number} max_speed_kmh
 * @property {number} fuel_used_l
 * @property {number|null} fuel_cost
 * @property {number} duration_s
 *
 * @typedef {Object} TripPoint
 * @property {number} latitude
 * @property {number} longitude
 * @property {number|null} speed_kmh
 * @property {number} recorded_at
 * @property {number|null} estimated - 1: GPS değil, kara yolundan tamamlandı
 */

export async function createTrip(startTime) {
  const db = getDb();
  const result = await db.run(
    'INSERT INTO trips (start_time) VALUES (?)',
    [startTime],
  );
  return result.changes?.lastId ?? -1;
}

export async function updateTripSummary(tripId, fields) {
  const db = getDb();
  const columns = Object.keys(fields);
  if (columns.length === 0) return;

  const setClause = columns.map((col) => `${col} = ?`).join(', ');
  const values = columns.map((col) => fields[col]);
  await db.run(`UPDATE trips SET ${setClause} WHERE id = ?`, [...values, tripId]);
}

export async function addTripPoint(tripId, latitude, longitude, speedKmh, recordedAt) {
  const db = getDb();
  await db.run(
    'INSERT INTO trip_points (trip_id, latitude, longitude, speed_kmh, recorded_at) VALUES (?, ?, ?, ?, ?)',
    [tripId, latitude, longitude, speedKmh, recordedAt],
  );
}

export async function listTrips(limit = 50) {
  try {
    const db = getDb();
    const result = await db.query(
      'SELECT * FROM trips WHERE end_time IS NOT NULL AND COALESCE(distance_km, 0) >= 0.01 ORDER BY start_time DESC LIMIT ?',
      [limit],
    );
    return result.values ?? [];
  } catch (error) {
    logError('trip-repository', 'Yolculuklar listelenemedi', error);
    return [];
  }
}

export async function listTripsSince(sinceUnixMs) {
  try {
    const db = getDb();
    const result = await db.query(
      'SELECT * FROM trips WHERE start_time >= ? AND end_time IS NOT NULL AND COALESCE(distance_km, 0) >= 0.01 ORDER BY start_time DESC',
      [sinceUnixMs],
    );
    return result.values ?? [];
  } catch (error) {
    logError('trip-repository', 'Belirli tarihten sonraki yolculuklar okunamadı', error);
    return [];
  }
}

export async function getTripDetail(tripId) {
  const db = getDb();
  const tripResult = await db.query('SELECT * FROM trips WHERE id = ?', [tripId]);
  const trip = tripResult.values?.[0] ?? null;
  const pointsResult = await db.query(
    'SELECT latitude, longitude, speed_kmh, recorded_at, estimated FROM trip_points WHERE trip_id = ? ORDER BY recorded_at ASC',
    [tripId],
  );
  return { trip, points: pointsResult.values ?? [] };
}

/** Boşlukları henüz kara yolundan tamamlanmamış son yolculuklar. */
export async function listTripsWithoutRoadCheck(limit = 30) {
  const result = await getDb().query(
    'SELECT id FROM trips WHERE end_time IS NOT NULL AND road_checked IS NULL ORDER BY start_time DESC LIMIT ?',
    [limit],
  );
  return result.values ?? [];
}

/** Yoldan tamamlanan noktaları ve düzelen mesafeyi tek işlemde yazar. */
export async function saveRoadRoute(trip, points, distanceKm) {
  const ratio = trip.distance_km > 0 ? distanceKm / trip.distance_km : 1;
  await getDb().executeSet([
    ...points.map((p) => ({
      statement: 'INSERT INTO trip_points (trip_id, latitude, longitude, speed_kmh, recorded_at, estimated) VALUES (?, ?, ?, ?, ?, 1)',
      values: [trip.id, p.latitude, p.longitude, p.speed_kmh, p.recorded_at],
    })),
    {
      statement: 'UPDATE trips SET distance_km = ?, avg_speed_kmh = ?, fuel_cost = ?, road_checked = 1 WHERE id = ?',
      values: [distanceKm, (trip.avg_speed_kmh ?? 0) * ratio, trip.fuel_cost == null ? null : trip.fuel_cost * ratio, trip.id],
    },
  ], true);
}

export async function deleteTrip(tripId) {
  const db = getDb();
  await db.run('DELETE FROM trip_points WHERE trip_id = ?', [tripId]);
  await db.run('DELETE FROM trips WHERE id = ?', [tripId]);
}

/** Uygulama sürüş sırasında kapandıysa: yakın zamanda yarım kalmış, sürdürülebilecek yolculuk. */
export async function findUnfinishedTrip(sinceUnixMs) {
  const result = await getDb().query(
    `SELECT t.id, MAX(p.recorded_at) AS last_at FROM trips t JOIN trip_points p ON p.trip_id = t.id
     WHERE t.end_time IS NULL GROUP BY t.id HAVING last_at >= ? ORDER BY last_at DESC LIMIT 1`,
    [sinceUnixMs],
  );
  const id = result.values?.[0]?.id;
  return id == null ? null : getTripDetail(id);
}

/**
 * Sürüş sırasında uygulama kapatılmışsa (telefon kapandı, Android süreci sonlandırdı) yarım kalan yolculuğu son
 * GPS noktasının zamanıyla tamamlar; böylece kayıt silinmez.
 * @param {number} minKm - Bundan kısa yarım kayıtlar yolculuk sayılmaz.
 * @param {number} [keepId] - Sürdürülmeyi bekleyen yolculuk.
 */
export async function recoverUnfinishedTrips(minKm, keepId = -1) {
  const db = getDb();
  const last = '(SELECT MAX(recorded_at) FROM trip_points WHERE trip_id = trips.id)';
  await db.run(
    `UPDATE trips SET end_time = ${last}, duration_s = (${last} - start_time) / 1000
     WHERE end_time IS NULL AND id != ? AND COALESCE(distance_km, 0) >= ?`,
    [keepId, minKm],
  );
}

/**
 * Önceki sürümlerden kalmış 0 km ve tamamlanmamış yolculukları temizler.
 * Yeni kayıt modeli hareket gerçekleşmeden trips satırı oluşturmadığı için
 * bu kayıtlar artık normal akışta yeniden oluşmaz.
 * @param {number} [keepId]
 * @returns {Promise<void>}
 */
export async function deleteInvalidTrips(keepId = -1) {
  const db = getDb();
  const invalid = '(end_time IS NULL OR COALESCE(distance_km, 0) < 0.01) AND id != ?';
  await db.run(`DELETE FROM trip_points WHERE trip_id IN (SELECT id FROM trips WHERE ${invalid})`, [keepId]);
  await db.run(`DELETE FROM trips WHERE ${invalid}`, [keepId]);
}

export async function sumDistanceSince(sinceUnixMs) {
  const db = getDb();
  const result = await db.query(
    'SELECT COALESCE(SUM(distance_km), 0) as total FROM trips WHERE start_time >= ? AND end_time IS NOT NULL AND COALESCE(distance_km, 0) >= 0.01',
    [sinceUnixMs],
  );
  return result.values?.[0]?.total ?? 0;
}

export async function getAggregateTripStats() {
  const db = getDb();
  const result = await db.query(
    'SELECT COALESCE(SUM(distance_km), 0) as dist, COALESCE(SUM(fuel_used_l), 0) as fuel FROM trips WHERE end_time IS NOT NULL AND COALESCE(distance_km, 0) >= 0.01',
  );
  const row = result.values?.[0] ?? { dist: 0, fuel: 0 };
  return { totalDistanceKm: row.dist, totalFuelL: row.fuel };
}
