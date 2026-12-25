/**
 * road-class.js
 * Bulunulan yolun sınıfı (otoyol, devlet yolu, sokak...) ve tek yönlü olup olmadığı. OpenFreeMap vektör karolarından
 * okunur; indirilmiş bölgede internetsiz de çalışır. Hız limitlerinin akla yatkınlığı bununla denetlenir.
 */

import { VectorTile } from '@mapbox/vector-tile';
import Protobuf from 'pbf';
import { getStoredItem } from './offline-region-store.js';
import { lonLatToTile } from './osm-tiles.js';
import { logWarn } from '../core/logger.js';

const TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
const Z = 14;
const MAX_TILES = 120;
const SNAP_METERS = 28;
const MAX_ANGLE = 35;
const RETRY_MS = 30000;
/** Önem sırası: ana yolun yanındaki servis yolu ya da bağlantı kolu ana yolun yerine geçmesin. */
const RANK = { motorway: 0, trunk: 1, primary: 2, secondary: 3, tertiary: 4, minor: 5, service: 6 };

/** @typedef {{cls: string, oneway: boolean, ramp: boolean, coords: [number, number][], box: number[]}} Road */
/** @type {Map<string, Road[]>} */
const tiles = new Map();
/** @type {Map<string, Promise<void>>} */
const loading = new Map();
/** @type {Map<string, number>} */
const failedAt = new Map();
let templatePromise = null;
let version = 0;

/** Yeni karo geldikçe artar; bununla yapılan hesaplar yenilenir. */
export const roadDataVersion = () => version;

function tileTemplate() {
  templatePromise ??= fetch(TILEJSON_URL).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }).then((json) => json.tiles[0]);
  templatePromise.catch(() => { templatePromise = null; });
  return templatePromise;
}

async function loadTile(x, y) {
  const key = `${x}/${y}`;
  if (tiles.has(key)) return undefined;
  if (loading.has(key)) return loading.get(key);
  if (Date.now() - (failedAt.get(key) ?? 0) < RETRY_MS) return undefined;
  const task = (async () => {
    try {
      let data = await (await getStoredItem(`v/${Z}/${key}`))?.blob?.arrayBuffer();
      if (!data) {
        const response = await fetch((await tileTemplate()).replace('{z}', Z).replace('{x}', x).replace('{y}', y));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        data = await response.arrayBuffer();
      }
      tiles.set(key, readRoads(data, x, y));
      if (tiles.size > MAX_TILES) tiles.delete(tiles.keys().next().value);
      version += 1;
    } catch (error) {
      failedAt.set(key, Date.now());
      logWarn('road-class', 'Yol karosu alınamadı', error);
    } finally {
      loading.delete(key);
    }
  })();
  loading.set(key, task);
  return task;
}

/** @returns {Road[]} */
function readRoads(data, x, y) {
  const layer = data.byteLength ? new VectorTile(new Protobuf(data)).layers.transportation : null;
  const roads = [];
  for (let i = 0; i < (layer?.length ?? 0); i += 1) {
    const feature = layer.feature(i);
    const { class: cls, oneway, ramp } = feature.properties;
    if (feature.type !== 2 || !(cls in RANK)) continue;
    const { geometry } = feature.toGeoJSON(x, y, Z);
    for (const line of geometry.type === 'LineString' ? [geometry.coordinates] : geometry.coordinates) {
      const lons = line.map((p) => p[0]);
      const lats = line.map((p) => p[1]);
      // Vektör karoda ters yönlü tek yön -1'dir; çizgi yönü çevrilir.
      const coords = line.map(([lon, lat]) => [lat, lon]);
      roads.push({ cls, oneway: Boolean(oneway), ramp: Boolean(ramp), coords: oneway === -1 ? coords.reverse() : coords, box: [Math.min(...lats), Math.min(...lons), Math.max(...lats), Math.max(...lons)] });
    }
  }
  return roads;
}

/** Verilen noktaların karolarını yükler. @param {[number, number][]} points - [lat, lon] */
export async function preloadRoads(points) {
  const wanted = new Map();
  for (const [lat, lon] of points) { const { x, y } = lonLatToTile(lat, lon, Z); wanted.set(`${x}/${y}`, [x, y]); }
  await Promise.all([...wanted.values()].slice(0, 48).map(([x, y]) => loadTile(x, y)));
}

/**
 * @param {number} lat
 * @param {number} lon
 * @param {number} heading - gidiş yönü (derece)
 * @returns {{cls: string, oneway: boolean, ramp: boolean}|null|undefined} null: yakında yol yok; undefined: veri henüz inmedi
 */
export function roadClassAt(lat, lon, heading) {
  const { x, y } = lonLatToTile(lat, lon, Z);
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  const padLat = SNAP_METERS / ky;
  const padLon = SNAP_METERS / kx;
  const roads = tiles.get(`${x}/${y}`);
  if (!roads) return undefined;
  let best = null;
  for (const road of roads) {
    const [s, w, n, e] = road.box;
    if (lat < s - padLat || lat > n + padLat || lon < w - padLon || lon > e + padLon) continue;
    for (let i = 0; i < road.coords.length - 1; i += 1) {
      const ax = (road.coords[i][1] - lon) * kx;
      const ay = (road.coords[i][0] - lat) * ky;
      const dx = (road.coords[i + 1][1] - lon) * kx - ax;
      const dy = (road.coords[i + 1][0] - lat) * ky - ay;
      const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
      const dist = Math.hypot(ax + t * dx, ay + t * dy);
      if (dist > SNAP_METERS) continue;
      const diff = Math.abs((((Math.atan2(dx, dy) * 180) / Math.PI - heading + 900) % 360) - 180);
      const angle = road.oneway ? diff : Math.min(diff, 180 - diff);
      if (angle > MAX_ANGLE) continue;
      const score = dist + angle * 0.3 + RANK[road.cls] * 3 + (road.ramp ? 4 : 0);
      if (!best || score < best.score) best = { score, road };
    }
  }
  return best ? { cls: best.road.cls, oneway: best.road.oneway, ramp: best.road.ramp } : null;
}
