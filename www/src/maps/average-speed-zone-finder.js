/**
 * average-speed-zone-finder.js
 * Yakındaki ortalama hız denetim koridorlarını OSM'deki resmî "average_speed" kayıtlarından bulur;
 * average-speed-corridor.js bunları kaydeder ve sürüşte duyurur.
 */

import { runOverpassQuery } from './overpass-client.js';
import { logInfo } from '../core/logger.js';

/**
 * @typedef {Object} DetectedZone
 * @property {string} name
 * @property {number} entryLat
 * @property {number} entryLon
 * @property {number} exitLat
 * @property {number} exitLon
 * @property {number} limitKmh
 */

/**
 * Verilen konum çevresinde RESMİ OSM ortalama hız ilişkisini arar.
 * @param {number} lat
 * @param {number} lon
 * @param {number} radiusMeters
 * @returns {Promise<DetectedZone[]>}
 */
export async function findOfficialAverageSpeedZones(lat, lon, radiusMeters) {
  const query = `[out:json][timeout:10];relation["enforcement"="average_speed"](around:${radiusMeters},${lat},${lon});out body;>;out skel qt;`;
  const elements = await runOverpassQuery(query);

  const relations = elements.filter((el) => el.type === 'relation');
  const nodesById = new Map(elements.filter((el) => el.type === 'node').map((n) => [n.id, n]));

  /** @type {DetectedZone[]} */
  const zones = [];

  for (const relation of relations) {
    const nodes = (role) => (relation.members ?? [])
      .filter((m) => m.type === 'node' && m.role === role)
      .map((m) => nodesById.get(m.ref))
      .filter(Boolean);
    // Yön "from" → "to" ile belirlidir; yoksa cihazların sırası kullanılır.
    const [from, to] = [nodes('from')[0], nodes('to')[0]];
    const points = from && to ? [from, to] : nodes('device');
    const limitKmh = Number(relation.tags?.maxspeed);

    if (points.length >= 2 && Number.isFinite(limitKmh)) {
      zones.push({
        name: relation.tags?.name ?? 'Ortalama Hız Denetimi',
        entryLat: points[0].lat,
        entryLon: points[0].lon,
        exitLat: points[points.length - 1].lat,
        exitLon: points[points.length - 1].lon,
        limitKmh,
      });
    }
  }

  return zones;
}

/**
 * Yalnızca OSM'de "ortalama hız denetimi" olarak KAYITLI koridorlar kullanılır. Eskiden kayıt yoksa yakındaki
 * herhangi iki radar koridor sayılıp kalıcı kaydediliyor, var olmayan koridorlar sesli duyuruluyordu.
 */
export async function findAverageSpeedZones(lat, lon, radiusMeters) {
  const official = await findOfficialAverageSpeedZones(lat, lon, radiusMeters);
  if (official.length > 0) logInfo('average-speed-zone-finder', `${official.length} resmi OSM koridoru bulundu`);
  return official;
}
