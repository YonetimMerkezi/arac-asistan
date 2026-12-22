/**
 * route-traffic.js
 * ---------------------------------------------------------------------------
 * Rotanın CANLI trafik durumu (TomTom vektör akış karoları).
 *
 * Haritadaki trafik katmanı bir resimdir ve kalın rota çizgisinin altında kalır; bu yüzden rotanın
 * kendisi hep mavi görünüyordu. Burada aynı verinin sayısal hâli indirilir, rota boyunca örneklenen
 * noktalar en yakın ve aynı yöne giden yol parçasıyla eşlenir ve renklenecek aralıklar çıkarılır.
 * Eşleşme yoksa o kısım boş bırakılır (rota mavi kalır): bilinmeyen yer "akıcı" gösterilmez.
 * ---------------------------------------------------------------------------
 */

import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import { getTomTomKey } from './tomtom-places.js';
import { logWarn } from '../core/logger.js';

const LAYER = 'Traffic flow';
const TIMEOUT_MS = 8000;
const SAMPLE_M = 40;
/** Yakın kısım ayrıntılı ve sık, uzak kısım kaba ve seyrek yenilenir (istek sayısı düşük kalsın). */
const NEAR = { zoom: 14, untilM: 20000, ttlMs: 110000, snapM: 22 };
const FAR = { zoom: 12, untilM: 150000, ttlMs: 600000, snapM: 32 };
/** Ters yönlü çizilmiş parça ancak yakında aynı yönlüsü yoksa seçilsin diye eklenen mesafe (m). */
const REVERSED_PENALTY_M = 12;
/** Bu kadar kısa boşluk/sıçrama komşusunun rengini alır. */
const SMOOTH_SAMPLES = 2;
const INDEX_DEG = 0.001;
const MAX_CACHED_TILES = 150;

/** Renk sınıfları; eşikler haritadaki trafik katmanıyla aynıdır (hızın, boş yoldaki hıza oranı). */
export const TRAFFIC_COLORS = { free: '#2bc82b', slow: '#ffe000', heavy: '#ff2323', jam: '#8b0a1a', closed: '#3c3c3c' };

export function trafficClass(level, closed = false) {
  if (closed || level < 0.01) return 'closed';
  if (level < 0.4) return 'jam';
  if (level < 0.8) return 'heavy';
  return level < 0.995 ? 'slow' : 'free';
}

/** @type {Map<string, {at: number, segments: Array}>} */
const tileCache = new Map();

const tileX = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const tileY = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};

/** Karodaki yol parçaları: [lat1, lon1, lat2, lon2, sınıf, yönü kesin mi]. */
export function decodeFlowTile(buffer, x, y, z) {
  const layer = new VectorTile(new Pbf(buffer)).layers[LAYER];
  const segments = [];
  if (!layer) return segments;
  for (let i = 0; i < layer.length; i++) {
    const feature = layer.feature(i);
    const p = feature.properties;
    if (feature.type !== 2 || (typeof p.traffic_level !== 'number' && !p.road_closure)) continue;
    const cls = trafficClass(p.traffic_level ?? 0, Boolean(p.road_closure));
    const g = feature.toGeoJSON(x, y, z).geometry;
    for (const line of g.type === 'MultiLineString' ? g.coordinates : [g.coordinates]) {
      for (let k = 1; k < line.length; k++) segments.push([line[k - 1][1], line[k - 1][0], line[k][1], line[k][0], cls, p.traffic_road_coverage === 'one_side']);
    }
  }
  return segments;
}

async function loadTile(z, x, y, ttlMs) {
  const key = `${z}/${x}/${y}`;
  const cached = tileCache.get(key);
  if (cached && Date.now() - cached.at < ttlMs) return cached.segments;
  try {
    const response = await fetch(`https://api.tomtom.com/traffic/map/4/tile/flow/relative/${key}.pbf?key=${getTomTomKey()}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const segments = decodeFlowTile(new Uint8Array(await response.arrayBuffer()), x, y, z);
    tileCache.delete(key);
    tileCache.set(key, { at: Date.now(), segments });
    if (tileCache.size > MAX_CACHED_TILES) tileCache.delete(tileCache.keys().next().value);
    return segments;
  } catch (error) {
    logWarn('route-traffic', `Trafik karosu alınamadı (${key})`, error?.message ?? error);
    return []; // eski trafik "canlı" diye gösterilmez
  }
}

const cellOf = (lat, lon) => `${Math.floor(lat / INDEX_DEG)}_${Math.floor(lon / INDEX_DEG)}`;

/** Parçaları ızgaraya dağıtır: her örnek noktası yalnızca çevresindekilere bakar. */
function buildIndex(segments) {
  const index = new Map();
  for (const s of segments) {
    const [y0, y1] = [Math.min(s[0], s[2]), Math.max(s[0], s[2])].map((v) => Math.floor(v / INDEX_DEG));
    const [x0, x1] = [Math.min(s[1], s[3]), Math.max(s[1], s[3])].map((v) => Math.floor(v / INDEX_DEG));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const key = `${y}_${x}`;
        if (index.has(key)) index.get(key).push(s); else index.set(key, [s]);
      }
    }
  }
  return index;
}

const angleDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

function matchSample(index, sample, snapM) {
  const { lat, lon, heading } = sample;
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  let best = null;
  const seen = new Set();
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      for (const s of index.get(cellOf(lat + dy * INDEX_DEG, lon + dx * INDEX_DEG)) ?? []) {
        if (seen.has(s)) continue;
        seen.add(s);
        const ax = (s[1] - lon) * kx;
        const ay = (s[0] - lat) * ky;
        const vx = (s[3] - s[1]) * kx;
        const vy = (s[2] - s[0]) * ky;
        const len2 = vx * vx + vy * vy;
        if (len2 === 0) continue;
        const t = Math.max(0, Math.min(1, -(ax * vx + ay * vy) / len2));
        const dist = Math.hypot(ax + t * vx, ay + t * vy);
        if (dist > snapM) continue;
        const diff = angleDiff((Math.atan2(vx, vy) * 180) / Math.PI, heading);
        const reversed = diff > 135;
        if (diff > 35 && !reversed) continue; // kesişen yol
        if (reversed && s[5]) continue; // iki yönlü yolun karşı şeridi
        const score = dist + (reversed ? REVERSED_PENALTY_M : 0);
        if (!best || score < best.score) best = { score, cls: s[4] };
      }
    }
  }
  return best?.cls ?? null;
}

/** Kısa boşlukları ve tek tük sıçramaları komşusuna uydurur (iki yanı aynıysa). */
function smooth(classes) {
  const out = [...classes];
  for (let i = 1; i < out.length; ) {
    if (out[i] === out[i - 1]) { i++; continue; }
    let j = i;
    while (j < out.length && out[j] === out[i]) j++;
    if (j < out.length && j - i <= SMOOTH_SAMPLES && out[j] === out[i - 1] && (out[i] === null || out[i - 1] !== null)) out.fill(out[i - 1], i, j);
    i = j;
  }
  return out;
}

/**
 * Rotanın ilerideki kısmının trafik aralıkları.
 * @param {[number, number][]} coords - [lat, lon]
 * @param {number[]} cum - her noktanın başlangıçtan mesafesi (m)
 * @param {number} fromM - aracın rotadaki yeri (m)
 * @returns {Promise<{from: number, to: number, cls: keyof TRAFFIC_COLORS}[]>} metre cinsinden aralıklar
 */
export async function loadRouteTraffic(coords, cum, fromM) {
  const samples = [];
  let seg = 0;
  const end = Math.min(cum[cum.length - 1], fromM + FAR.untilM);
  for (let m = fromM + SAMPLE_M / 2; m < end; m += SAMPLE_M) {
    while (seg < cum.length - 2 && cum[seg + 1] < m) seg++;
    const a = coords[seg];
    const b = coords[seg + 1];
    const t = (m - cum[seg]) / ((cum[seg + 1] - cum[seg]) || 1);
    const lat = a[0] + (b[0] - a[0]) * t;
    const lon = a[1] + (b[1] - a[1]) * t;
    const heading = (Math.atan2((b[1] - a[1]) * Math.cos((lat * Math.PI) / 180), b[0] - a[0]) * 180) / Math.PI;
    samples.push({ m, lat, lon, heading, range: m - fromM < NEAR.untilM ? NEAR : FAR });
  }

  const classes = new Array(samples.length).fill(null);
  await Promise.all([NEAR, FAR].map(async (range) => {
    const tiles = new Map();
    samples.forEach((s) => {
      if (s.range !== range) return;
      const x = tileX(s.lon, range.zoom);
      const y = tileY(s.lat, range.zoom);
      tiles.set(`${x}_${y}`, [x, y]);
    });
    const loaded = await Promise.all([...tiles.values()].map(([x, y]) => loadTile(range.zoom, x, y, range.ttlMs)));
    const index = buildIndex(loaded.flat());
    samples.forEach((s, i) => { if (s.range === range) classes[i] = matchSample(index, s, range.snapM); });
  }));

  const result = [];
  smooth(classes).forEach((cls, i) => {
    if (!cls) return;
    const from = samples[i].m - SAMPLE_M / 2;
    const to = Math.min(end, from + SAMPLE_M);
    const last = result[result.length - 1];
    if (last && last.cls === cls && Math.abs(last.to - from) < 1) last.to = to;
    else result.push({ from, to, cls });
  });
  return result;
}

/** Rota çizgisinin iki mesafe (m) arasındaki parçası, [lat, lon] noktalarıyla. */
export function sliceRoute(coords, cum, from, to) {
  const at = (m, i) => {
    const t = (m - cum[i]) / ((cum[i + 1] - cum[i]) || 1);
    return [coords[i][0] + (coords[i + 1][0] - coords[i][0]) * t, coords[i][1] + (coords[i + 1][1] - coords[i][1]) * t];
  };
  let lo = 0;
  let hi = cum.length - 2;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (cum[mid] <= from) lo = mid; else hi = mid - 1; }
  const out = [at(from, lo)];
  let i = lo + 1;
  for (; i < cum.length - 1 && cum[i] < to; i++) out.push(coords[i]);
  out.push(at(Math.min(to, cum[cum.length - 1]), i - 1));
  return out;
}
