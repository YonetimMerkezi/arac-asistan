/**
 * speed-limit-service.js
 * ---------------------------------------------------------------------------
 * Yol hız limitleri (OpenStreetMap `maxspeed` etiketi).
 *
 * Başarıyla indirilen hücreler cihaza (localStorage) da yazılır; Overpass çalışmasa
 * ya da internet olmasa bile daha önce gidilen bölgelerin limitleri yerelden gelir.
 *
 * Eskiden her konumda tek tek Overpass'e "en yakın yol" sorusu atılıyordu;
 * Overpass aynaları sık sık hata verdiği için limit hiç gelmiyordu. Şimdi:
 *   1. Aracın çevresindeki `maxspeed` etiketli yollar (geometrisiyle) hücre hücre (0,04°)
 *      indirilip bellekte tutulur; sonraki konumlar ağa gitmeden yerelden çözülür.
 *   2. Limit, araca en yakın (ve yönü uyumlu) yolun etiketinden okunur.
 *   3. Etiket yoksa, çağıran taraf yol sınıfından tahmin kullanabilir
 *      (`defaultLimitForRoadClass`) - tahmin her zaman "≈" ile işaretlenmelidir.
 * ---------------------------------------------------------------------------
 */

import { runOverpassQuery } from './overpass-client.js';
import { logInfo, logWarn } from '../core/logger.js';

/** @type {number} Önbellek hücre boyutu (derece, ≈4,4 km). */
const CELL_DEG = 0.04;

/** @type {number} Araç bir yola bu kadar (metre) yakınsa o yolun limiti geçerli sayılır. */
const SNAP_METERS = 28;

/** @type {Map<string, {ways: LimitWay[], at: number}>} */
const cellCache = new Map();

/** @type {Map<string, Promise<void>>} Aynı hücrenin çifte indirilmesini önler. */
const inflight = new Map();

/** @type {number} Başarısız hücre için yeniden deneme bekleme süresi (ms). */
const RETRY_AFTER_MS = 25000;

/** @type {Map<string, number>} */
const failedAt = new Map();

/** Kalıcı önbellek: en fazla bu kadar hücre tutulur (en eskiler atılır). */
const STORE_PREFIX = 'sda.speedcell.';
const STORE_MAX_CELLS = 40;
/** Kalıcı hücrenin geçerlilik süresi (30 gün) - OSM limitleri nadiren değişir. */
const STORE_TTL_MS = 30 * 24 * 3600 * 1000;

function readStoredCell(key) {
  try {
    const raw = localStorage.getItem(STORE_PREFIX + key);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || Date.now() - data.at > STORE_TTL_MS) {
      localStorage.removeItem(STORE_PREFIX + key);
      return null;
    }
    return { at: data.at, ways: data.ways.map((w) => ({ limit: w[0], name: w[1], oneway: !!w[2], coords: w[3] })) };
  } catch {
    return null;
  }
}

function writeStoredCell(key, entry) {
  try {
    const compact = entry.ways.map((w) => [w.limit, w.name, w.oneway ? 1 : 0, w.coords.map(([a, b]) => [Math.round(a * 1e5) / 1e5, Math.round(b * 1e5) / 1e5])]);
    const save = () => localStorage.setItem(STORE_PREFIX + key, JSON.stringify({ at: entry.at, ways: compact }));
    try {
      save();
    } catch {
      pruneStoredCells(0);
      save();
    }
    pruneStoredCells(STORE_MAX_CELLS);
  } catch (error) {
    logWarn('speed-limit-service', 'Hız limiti hücresi cihaza yazılamadı', error);
  }
}

/** Kalıcı hücre sayısını `keep` değerine indirir (en eski önce silinir). */
function pruneStoredCells(keep) {
  const items = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k?.startsWith(STORE_PREFIX)) continue;
    let at = 0;
    try { at = JSON.parse(localStorage.getItem(k)).at ?? 0; } catch { /* bozuk kayıt silinir */ }
    items.push({ k, at });
  }
  items.sort((a, b) => b.at - a.at);
  for (const { k } of items.slice(keep)) localStorage.removeItem(k);
}

/**
 * @typedef {Object} LimitWay
 * @property {number} limit - km/h
 * @property {string} name
 * @property {boolean} oneway
 * @property {[number, number][]} coords - [lat, lon]
 */

const cellKey = (lat, lon) => `${Math.floor(lat / CELL_DEG)}_${Math.floor(lon / CELL_DEG)}`;

/**
 * OSM'nin "maxspeed" etiketini (ör. "50", "50 mph", "TR:urban") km/h'ye çevirir.
 * @param {string} tagValue
 * @returns {number|null}
 */
export function parseMaxspeedTag(tagValue) {
  const text = String(tagValue ?? '');
  if (/urban/i.test(text)) return 50;
  if (/rural/i.test(text)) return 90;
  if (/motorway/i.test(text)) return 120;
  const numericMatch = text.match(/(\d+)/);
  if (!numericMatch) return null;
  const value = parseInt(numericMatch[1], 10);
  return /mph/i.test(text) ? Math.round(value * 1.60934) : value;
}

/**
 * Yol sınıfından (OpenMapTiles `class` ya da OSM `highway`) TAHMİNİ yasal limit.
 * Türkiye: otoyol 120, bölünmüş yol 110, şehir dışı diğer yollar 90, yerleşim içi 50.
 * @param {string} roadClass
 * @param {boolean} [urban=false]
 * @returns {number|null}
 */
export function defaultLimitForRoadClass(roadClass, urban = false) {
  const c = String(roadClass ?? '').replace('_link', '');
  if (c === 'motorway') return 120;
  if (urban) return ['trunk', 'primary', 'secondary', 'tertiary', 'minor', 'residential', 'service', 'unclassified', 'living_street'].includes(c) ? 50 : null;
  if (c === 'trunk') return 110;
  if (['primary', 'secondary'].includes(c)) return 90;
  if (['tertiary', 'unclassified', 'minor'].includes(c)) return 70;
  if (['residential', 'service', 'living_street'].includes(c)) return 50;
  return null;
}

/**
 * Bir hücredeki maxspeed etiketli yolları indirir (başarısızsa sessizce boş bırakır).
 * @param {number} lat
 * @param {number} lon
 * @returns {Promise<void>}
 */
function loadCell(lat, lon) {
  const key = cellKey(lat, lon);
  if (cellCache.has(key)) return Promise.resolve();
  const stored = readStoredCell(key);
  if (stored) {
    cellCache.set(key, stored);
    return Promise.resolve();
  }
  if (inflight.has(key)) return inflight.get(key);
  if (Date.now() - (failedAt.get(key) ?? 0) < RETRY_AFTER_MS) return Promise.resolve();

  const south = Math.floor(lat / CELL_DEG) * CELL_DEG;
  const west = Math.floor(lon / CELL_DEG) * CELL_DEG;
  const bbox = `${south.toFixed(4)},${west.toFixed(4)},${(south + CELL_DEG).toFixed(4)},${(west + CELL_DEG).toFixed(4)}`;
  const query = `[out:json][timeout:25];way[highway][maxspeed](${bbox});out tags geom;`;

  const task = (async () => {
    try {
      const elements = await runOverpassQuery(query, { strict: true }); // alınamayan hücre "limit yok" diye saklanmaz, yeniden denenir
      /** @type {LimitWay[]} */
      const ways = [];
      for (const el of elements ?? []) {
        const limit = parseMaxspeedTag(el.tags?.maxspeed);
        if (!limit || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
        ways.push({
          limit,
          name: el.tags?.name ?? el.tags?.ref ?? '',
          oneway: el.tags?.oneway === 'yes',
          coords: el.geometry.map((g) => [g.lat, g.lon]),
        });
      }
      const entry = { ways, at: Date.now() };
      cellCache.set(key, entry);
      if (ways.length > 0) writeStoredCell(key, entry);
      logInfo('speed-limit-service', `Hız limiti hücresi yüklendi (${ways.length} yol)`);
    } catch (error) {
      failedAt.set(key, Date.now());
      logWarn('speed-limit-service', 'Hız limiti hücresi indirilemedi', error);
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, task);
  return task;
}

/**
 * Aracın çevresindeki (ve gidiş yönündeki) hücreleri önceden yükler.
 * @param {number} lat
 * @param {number} lon
 * @param {number|null} [headingDeg]
 * @returns {Promise<void>}
 */
export async function preloadLimitsAround(lat, lon, headingDeg = null) {
  const tasks = [loadCell(lat, lon)];
  if (headingDeg !== null && headingDeg !== undefined) {
    const rad = (headingDeg * Math.PI) / 180;
    const ahead = 0.025; // ≈2,8 km ileri
    tasks.push(loadCell(lat + Math.cos(rad) * ahead, lon + Math.sin(rad) * ahead / Math.cos((lat * Math.PI) / 180)));
  }
  await Promise.all(tasks);
}

/** Yerel (düz) düzlemde nokta-doğru parçası mesafesi (metre) ve doğru parçasının yönü (derece). */
function segmentInfo(lat, lon, a, b) {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180);
  const ky = 110540;
  const px = 0;
  const py = 0;
  const ax = (a[1] - lon) * kx;
  const ay = (a[0] - lat) * ky;
  const bx = (b[1] - lon) * kx;
  const by = (b[0] - lat) * ky;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  const raw = t;
  t = Math.max(0, Math.min(1, t));
  const past = Math.abs(raw - t) * Math.sqrt(len2); // parçanın ucundan yol yönünde ne kadar taşıldı (m)
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return { past, atStart: raw < 0, dist: Math.hypot(cx - px, cy - py), bearing: ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360 };
}

const angleDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

/**
 * Yerel önbellekten, verilen konuma en uygun yolun limitini bulur (ağa gitmez).
 * @param {number} lat
 * @param {number} lon
 * @param {number|null} [headingDeg]
 * @returns {{limit: number, name: string}|null}
 */
export function findLimitAt(lat, lon, headingDeg = null) {
  const entry = cellCache.get(cellKey(lat, lon));
  if (!entry) return null;
  let best = null;
  for (const way of entry.ways) {
    for (let i = 0; i < way.coords.length - 1; i++) {
      const info = segmentInfo(lat, lon, way.coords[i], way.coords[i + 1]);
      if (info.dist > SNAP_METERS) continue;
      // Yolun ucu geçildiyse o yolun limiti biter (eski limit bir süre daha sürmesin).
      if (info.past > 10 && i === (info.atStart ? 0 : way.coords.length - 2)) continue;
      let score = info.dist;
      if (headingDeg !== null && headingDeg !== undefined) {
        const diff = angleDiff(info.bearing, headingDeg);
        const aligned = way.oneway ? diff : Math.min(diff, 180 - diff); // çift yönlü yolda ters yön de uyumlu; tek yönlüde karşı şerit sayılmaz
        if (aligned > 60) continue;
        score += aligned * 0.3;
      }
      if (!best || score < best.score) best = { score, limit: way.limit, name: way.name };
    }
  }
  return best ? { limit: best.limit, name: best.name } : null;
}

/**
 * Rota servisinin verdiği limit bölümlerinden, rotanın `index` numaralı parçası (index -> index+1) için geçerli olanı.
 * Bölümün `to` noktası bir sonraki bölümün başlangıcıdır: o noktadan çıkan parça YENİ limite aittir.
 * @param {{from: number, to: number, kmh: number}[]|undefined} limits
 * @param {number} index
 * @returns {number|null}
 */
export function routeLimitAt(limits, index) {
  return limits?.find((l) => index >= l.from && index < l.to)?.kmh ?? null;
}

/** OSM etiketi kesilince, rota servisinin limiti de değişmediyse son etiket bu kadar metre daha geçerli sayılır. */
const TAG_CARRY_M = 2000;

/**
 * Rotanın bir bölümündeki her parça (index -> index+1) için geçerli limit. Ekrandaki rozet, yol üstündeki
 * tabelalar ve sesli uyarı AYNI sonucu kullanır; eskiden rozet TomTom'dan, tabela OSM'den geldiği için çelişiyordu.
 * Öncelik: o yolun OSM etiketi, yoksa rota servisinin limiti. Aynı yolda etiket kısa süre kesilirse iki kaynak
 * arasında gidip gelinmez, son etiket sürdürülür.
 * @param {[number, number][]} coords - [lat, lon]
 * @param {number[]} cum - başlangıçtan mesafe (m)
 * @param {{from: number, to: number, kmh: number}[]|undefined} sections
 * @param {number} fromIndex
 * @param {number} toIndex
 * @returns {Map<number, number>} parça numarası -> km/sa (bilinmeyen parça yer almaz)
 */
export function limitsAlongRoute(coords, cum, sections, fromIndex, toIndex) {
  const result = new Map();
  let tag = null;
  for (let i = Math.max(0, fromIndex); i < Math.min(toIndex, coords.length - 1); i++) {
    const [aLat, aLon] = coords[i];
    const [bLat, bLon] = coords[i + 1];
    const lat = (aLat + bLat) / 2;
    const heading = ((Math.atan2((bLon - aLon) * Math.cos((lat * Math.PI) / 180), bLat - aLat) * 180) / Math.PI + 360) % 360;
    const found = findLimitAt(lat, (aLon + bLon) / 2, heading);
    const service = routeLimitAt(sections, i);
    if (found) tag = { limit: found.limit, service, at: cum[i] };
    else if (tag && (tag.service !== service || cum[i] - tag.at > TAG_CARRY_M)) tag = null;
    const limit = tag?.limit ?? service;
    if (limit) result.set(i, limit);
  }
  return result;
}

/**
 * Geriye dönük uyumluluk: (Harita sekmesi, hız uyarısı) tek konum için limit döndürür.
 * @param {number} lat
 * @param {number} lon
 * @returns {Promise<number|null>}
 */
export async function getSpeedLimitNear(lat, lon) {
  await preloadLimitsAround(lat, lon);
  return findLimitAt(lat, lon)?.limit ?? null;
}
