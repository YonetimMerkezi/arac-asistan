/**
 * overpass-client.js
 * OpenStreetMap Overpass sorguları + POI worker yedeği.
 */
import { Preferences } from '@capacitor/preferences';
import { logWarn } from '../core/logger.js';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.nchc.org.tw/api/interpreter',
];

const REQUEST_TIMEOUT_MS = 12000;
const POI_WORKER_ENDPOINT = 'https://istasyon.sedonet23.workers.dev/';

/** GitHub Actions'ın haftalık ürettiği, Türkiye'deki tüm akaryakıt istasyonlarının OSM konumları
 * (1°x1° karolar, bkz. scripts/veri-cek-istasyonlar.js). Canlı sorgular boş dönerse son çare. */
const STATIC_STATION_BASE = 'https://raw.githubusercontent.com/YonetimMerkezi/arac-asistan/main/veri/istasyonlar/';
const STATIC_TILE_TIMEOUT_MS = 8000;
const POI_WORKER_TIMEOUT_MS = 9000;
const STATIC_TILE_TTL_MS = 6 * 60 * 60 * 1000;

/** @type {Map<string, {rows: Array, fetchedAt: number}>} Karo anahtarı -> satırlar. */
const staticTileCache = new Map();

// Cihaz önbelleği: canlı yakıt sorgusu başarılı olunca yakın çevre telefona kaydedilir;
// internet/Overpass yokken son bilinen istasyonlar gösterilir.
const DEVICE_CACHE_INDEX_KEY = 'sda_fuel_poi_index';
const DEVICE_CACHE_PREFIX = 'sda_fuel_poi_';
const DEVICE_CACHE_CELL_DEG = 0.1; // ~11 km'lik ızgara
const DEVICE_CACHE_MAX_CELLS = 40;
const DEVICE_CACHE_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000; // 60 gün

const cellKey = (lat, lon) => `${Math.round(lat / DEVICE_CACHE_CELL_DEG)}_${Math.round(lon / DEVICE_CACHE_CELL_DEG)}`;

async function saveDeviceCache(lat, lon, elements) {
  try {
    const key = cellKey(lat, lon);
    const slim = elements.map((e) => ({ id: e.id, type: e.type, lat: e.lat ?? e.center?.lat, lon: e.lon ?? e.center?.lon, name: e.name ?? e.tags?.name ?? null, brand: e.brand ?? e.tags?.brand ?? e.tags?.operator ?? null }))
      .filter((e) => typeof e.lat === 'number' && typeof e.lon === 'number');
    await Preferences.set({ key: DEVICE_CACHE_PREFIX + key, value: JSON.stringify({ t: Date.now(), elements: slim }) });

    const { value } = await Preferences.get({ key: DEVICE_CACHE_INDEX_KEY });
    const index = (value ? JSON.parse(value) : []).filter((k) => k !== key);
    index.push(key);
    while (index.length > DEVICE_CACHE_MAX_CELLS) {
      await Preferences.remove({ key: DEVICE_CACHE_PREFIX + index.shift() });
    }
    await Preferences.set({ key: DEVICE_CACHE_INDEX_KEY, value: JSON.stringify(index) });
  } catch (error) {
    logWarn('overpass-client', 'Cihaz önbelleğine yazılamadı', error);
  }
}

async function loadDeviceCache(lat, lon, radiusMeters) {
  try {
    const span = Math.ceil(radiusMeters / 111320 / DEVICE_CACHE_CELL_DEG) + 1;
    const cLa = Math.round(lat / DEVICE_CACHE_CELL_DEG);
    const cLo = Math.round(lon / DEVICE_CACHE_CELL_DEG);
    const seen = new Map();
    for (let a = -span; a <= span; a++) {
      for (let b = -span; b <= span; b++) {
        const { value } = await Preferences.get({ key: `${DEVICE_CACHE_PREFIX}${cLa + a}_${cLo + b}` });
        if (!value) continue;
        const entry = JSON.parse(value);
        if (Date.now() - entry.t > DEVICE_CACHE_MAX_AGE_MS) continue;
        for (const e of entry.elements) {
          const dy = (e.lat - lat) * 111320;
          const dx = (e.lon - lon) * 111320 * Math.cos((lat * Math.PI) / 180);
          if (Math.hypot(dx, dy) <= radiusMeters) seen.set(`${e.type}${e.id}`, e);
        }
      }
    }
    return [...seen.values()];
  } catch (error) {
    logWarn('overpass-client', 'Cihaz önbelleği okunamadı', error);
    return [];
  }
}

/**
 * Yakındaki etiketli OSM öğelerini getirir.
 * Yakıt sorgusunda Worker ile doğrudan Overpass paralel kullanılır; sonuçlar
 * birleştirilir. Böylece Worker önbelleği eski kalsa bile yeni istasyonlar
 * doğrudan OSM'den gelebilir. Overpass sorgusu node/way/relation kapsar.
 */
export async function queryNearbyTaggedNodes(lat, lon, radiusMeters, tagKey, tagValue) {
  const isFuel = tagKey === 'amenity' && tagValue === 'fuel';

  const workerPromise = queryPoiWorker(lat, lon, radiusMeters, tagKey, tagValue);
  const directPromise = isFuel
    ? queryDirectNearby(lat, lon, radiusMeters, tagKey, tagValue)
    : Promise.resolve([]);

  const [workerResults, directResults] = await Promise.all([workerPromise, directPromise]);
  const merged = mergeElements(workerResults, directResults);
  if (merged.length > 0) {
    if (isFuel) void saveDeviceCache(lat, lon, merged);
    return merged;
  }

  // Yakıt dışı kategorilerde Worker sonuç vermezse doğrudan Overpass'a düş.
  if (!isFuel) return queryDirectNearby(lat, lon, radiusMeters, tagKey, tagValue);

  // Yakıt: canlı kaynakların ikisi de boşsa (ağ engeli / Overpass yoğunluğu) önce cihazdaki
  // son bilinen sonuçlara, o da yoksa GitHub'daki statik konumlara düş.
  const offline = await loadDeviceCache(lat, lon, radiusMeters);
  if (offline.length > 0) {
    logWarn('overpass-client', `Canlı sorgular boş; cihaz önbelleği kullanıldı (${offline.length})`);
    return offline;
  }
  return queryStaticFuelStations(lat, lon, radiusMeters);
}

/**
 * Statik karolardan, verilen noktanın yarıçapındaki akaryakıt istasyonlarını döndürür.
 * @returns {Promise<Array<{id:number,type:string,lat:number,lon:number,name:string|null,brand:string|null}>>}
 */
async function queryStaticFuelStations(lat, lon, radiusMeters) {
  const dLat = radiusMeters / 111320;
  const dLon = radiusMeters / (111320 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
  const keys = new Set();
  for (const la of [lat - dLat, lat + dLat]) {
    for (const lo of [lon - dLon, lon + dLon]) keys.add(`${Math.floor(la)}_${Math.floor(lo)}`);
  }

  const tiles = await Promise.all([...keys].map((key) => loadStaticTile(key)));
  const typeOf = { n: 'node', w: 'way', r: 'relation' };
  const result = [];
  for (const rows of tiles) {
    for (const [ref, rLat, rLon, name, brand] of rows) {
      const dy = (rLat - lat) * 111320;
      const dx = (rLon - lon) * 111320 * Math.cos((lat * Math.PI) / 180);
      if (Math.hypot(dx, dy) > radiusMeters) continue;
      result.push({ id: Number(ref.slice(1)), type: typeOf[ref[0]] ?? 'node', lat: rLat, lon: rLon, name, brand });
    }
  }
  if (result.length > 0) logWarn('overpass-client', `Canlı sorgular boş; statik istasyon verisi kullanıldı (${result.length})`);
  return result;
}

async function loadStaticTile(key) {
  const cached = staticTileCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < STATIC_TILE_TTL_MS) return cached.rows;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STATIC_TILE_TIMEOUT_MS);
  try {
    const response = await fetch(`${STATIC_STATION_BASE}${key}.json`, { signal: controller.signal });
    if (!response.ok) return []; // 404: o karoda istasyon yok (deniz vb.)
    const rows = await response.json();
    staticTileCache.set(key, { rows, fetchedAt: Date.now() });
    return rows;
  } catch (error) {
    logWarn('overpass-client', `Statik istasyon karosu alınamadı: ${key}`, error);
    return cached?.rows ?? [];
  } finally {
    clearTimeout(timeout);
  }
}

async function queryPoiWorker(lat, lon, radiusMeters, tagKey, tagValue) {
  try {
    const cacheBust = Date.now();
    const url = `${POI_WORKER_ENDPOINT}?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&radius=${encodeURIComponent(radiusMeters)}&tag=${encodeURIComponent(`${tagKey}=${tagValue}`)}&fresh=1&_=${cacheBust}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POI_WORKER_TIMEOUT_MS);
    let response;
    try {
      response = await fetch(url, { cache: 'no-store', headers: { 'Cache-Control': 'no-cache' }, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      logWarn('overpass-client', `POI worker HTTP ${response.status}`);
      return [];
    }
    const data = await response.json();
    if (!data?.success) return [];
    return (data.elements ?? []).map(normalizeElement).filter(Boolean);
  } catch (error) {
    logWarn('overpass-client', 'POI worker erişilemedi', error);
    return [];
  }
}

async function queryDirectNearby(lat, lon, radiusMeters, tagKey, tagValue) {
  const query = buildRadiusNodeQuery(lat, lon, radiusMeters, `"${tagKey}"="${tagValue}"`);
  const elements = await runOverpassQuery(query);
  return elements.map(normalizeElement).filter(Boolean);
}

function normalizeElement(el) {
  const lat = typeof el?.lat === 'number' ? el.lat : el?.center?.lat;
  const lon = typeof el?.lon === 'number' ? el.lon : el?.center?.lon;
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;
  return {
    id: el.id ?? null,
    type: el.type ?? 'node',
    lat,
    lon,
    name: el.name ?? el.tags?.name ?? null,
    brand: el.brand ?? el.tags?.brand ?? el.tags?.operator ?? null,
  };
}

function mergeElements(...groups) {
  const map = new Map();
  for (const group of groups) {
    for (const el of group ?? []) {
      const key = el.id != null
        ? `${el.type ?? 'node'}:${el.id}`
        : `${Number(el.lat).toFixed(5)}:${Number(el.lon).toFixed(5)}`;
      if (!map.has(key)) map.set(key, el);
    }
  }
  return [...map.values()];
}

/**
 * @param {string} query
 * @param {{strict?: boolean}} [options] - strict: hiçbir sunucu tam yanıt vermezse boş liste yerine HATA verilir
 *   (sonucu saklayan çağıranlar "veri yok" ile "alınamadı"yı ayırabilsin).
 */
export async function runOverpassQuery(query, { strict = false } = {}) {
  for (const endpoint of OVERPASS_ENDPOINTS) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        body: `data=${encodeURIComponent(query)}`,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal: controller.signal,
      });
      if (!response.ok) {
        logWarn('overpass-client', `${endpoint} başarısız: HTTP ${response.status}`);
        continue;
      }
      const data = await response.json();
      // Overpass zaman aşımında HTTP 200 ile yarım/boş liste döner; hatayı yalnızca "remark" alanında bildirir.
      if (strict && /error/i.test(data.remark ?? '')) {
        logWarn('overpass-client', `${endpoint} yarım yanıt: ${data.remark}`);
        continue;
      }
      return data.elements ?? [];
    } catch (error) {
      logWarn('overpass-client', `${endpoint} sorgusu başarısız`, error);
    } finally {
      clearTimeout(timeout);
    }
  }
  logWarn('overpass-client', 'Tüm Overpass aynaları başarısız oldu');
  if (strict) throw new Error('Overpass sunucularından yanıt alınamadı');
  return [];
}

/**
 * İsim geriye dönük uyumluluk için korunur; artık yalnızca node değil,
 * node + way + relation arar. Way/relation koordinatı `center` ile gelir.
 */
export function buildRadiusNodeQuery(lat, lon, radiusMeters, tagFilter) {
  return `[out:json][timeout:12];nwr[${tagFilter}](around:${radiusMeters},${lat},${lon});out center tags;`;
}

export function buildBboxNodeQuery(bbox, tagFilter) {
  return `[out:json][timeout:25];nwr[${tagFilter}](${bbox.south},${bbox.west},${bbox.north},${bbox.east});out center tags;`;
}

export function buildNearestRoadQuery(lat, lon, radiusMeters) {
  return `[out:json][timeout:8];way[highway][maxspeed](around:${radiusMeters},${lat},${lon});out tags 5;`;
}
