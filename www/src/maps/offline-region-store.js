/**
 * offline-region-store.js
 * ---------------------------------------------------------------------------
 * "Bölge indir" özelliğinin IndexedDB depolama katmanı.
 *
 * Üç mağaza (object store) tutulur:
 *  - regions: indirilen her bölgenin meta verisi (ad, sınırlar, tarih, karo/POI sayısı).
 *  - tiles: harita dosyaları; vektör karo "v/z/x/y", stil/yazı/simge "a/...", eski resim karolar "z/x/y". Bölgeler
 *    arasında PAYLAŞILIR (aynı karo iki bölgede de olsa bir kez saklanır).
 *  - pois: yakıt/hastane/otopark/servis noktaları, anahtar "kategori:osmId"
 *    (aynı nokta birden fazla bölgede görülürse regionIds listesine eklenir,
 *    tekilliği bozulmaz).
 *
 * Bölge silinince yalnızca ona ait noktalar ve hiçbir bölgenin kullanmadığı karolar da silinir, yer açılır.
 * ---------------------------------------------------------------------------
 */

import { lonLatToTile } from './osm-tiles.js';

const DB_NAME = 'sda-offline-regions';
const DB_VERSION = 1;
const STORE_REGIONS = 'regions';
const STORE_TILES = 'tiles';
const STORE_POIS = 'pois';

/** @type {Promise<IDBDatabase>|null} */
let dbPromise = null;

/**
 * @typedef {Object} OfflineRegion
 * @property {string} id
 * @property {string} name
 * @property {{south:number, west:number, north:number, east:number}} bbox
 * @property {number} minZoom
 * @property {number} maxZoom
 * @property {number} downloadedAt - Unix ms.
 * @property {number} tileCount
 * @property {number|null} poiCount - null: noktalar alınamadı.
 * @property {number} [bytes]
 * @property {'vector'} [format] - Yoksa eski resim karo bölgesidir.
 */

/**
 * @typedef {Object} OfflinePoi
 * @property {string} uid - "kategori:osmId" (osmId yoksa "kategori:lat,lon").
 * @property {string} category
 * @property {number|string|null} id
 * @property {string} name
 * @property {string|null} brand
 * @property {number} lat
 * @property {number} lon
 * @property {string[]} regionIds
 */

/**
 * @returns {Promise<IDBDatabase>}
 */
function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB bu ortamda yok'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_REGIONS)) {
        db.createObjectStore(STORE_REGIONS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_TILES)) {
        db.createObjectStore(STORE_TILES, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_POIS)) {
        const poiStore = db.createObjectStore(STORE_POIS, { keyPath: 'uid' });
        poiStore.createIndex('byCategory', 'category');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

/**
 * @param {string} storeName
 * @param {IDBTransactionMode} mode
 * @returns {Promise<IDBObjectStore>}
 */
async function store(storeName, mode) {
  const db = await openDb();
  return db.transaction(storeName, mode).objectStore(storeName);
}

/**
 * @param {IDBRequest} request
 * @returns {Promise<any>}
 */
function promisify(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Harita dosyalarını tek işlemde yazar. Yer kalmadıysa hata fırlatır.
 * @param {{key: string, blob?: Blob, value?: unknown, version?: string}[]} items
 */
export async function saveItems(items) {
  const s = await store(STORE_TILES, 'readwrite');
  await new Promise((resolve, reject) => {
    s.transaction.oncomplete = () => resolve();
    s.transaction.onerror = () => reject(s.transaction.error);
    s.transaction.onabort = () => reject(s.transaction.error);
    items.forEach((item) => s.put(item));
  });
}

/** @param {string} key */
export async function getStoredItem(key) {
  try {
    return await promisify((await store(STORE_TILES, 'readonly')).get(key)) ?? null;
  } catch {
    return null; // IndexedDB yoksa/başarısızsa "indirilmemiş" sayılır
  }
}

/**
 * @param {number} z
 * @param {number} x
 * @param {number} y
 * @returns {Promise<Blob|null>}
 */
export async function getTileBlob(z, x, y) {
  return (await getStoredItem(`${z}/${x}/${y}`))?.blob ?? null;
}

/**
 * @param {OfflineRegion} region
 */
export async function saveRegion(region) {
  const s = await store(STORE_REGIONS, 'readwrite');
  await promisify(s.put(region));
  await listRegions();
}

/** @type {OfflineRegion[]} Son okunan liste. */
let regions = [];

/** Bu nokta indirilmiş (vektör) bir bölgenin içinde mi? listRegions en az bir kez çağrılmış olmalı. */
export const isDownloadedAt = (lat, lon) => regions.some(({ format, bbox }) => format === 'vector' && lat <= bbox.north && lat >= bbox.south && lon >= bbox.west && lon <= bbox.east);

/**
 * @returns {Promise<OfflineRegion[]>}
 */
export async function listRegions() {
  try {
    const s = await store(STORE_REGIONS, 'readonly');
    const all = await promisify(s.getAll());
    regions = (all ?? []).sort((a, b) => b.downloadedAt - a.downloadedAt);
    return regions;
  } catch {
    return [];
  }
}

/**
 * Bir kategorideki POI'leri, verilen bölge kimliğiyle ilişkilendirerek kaydeder.
 * Aynı nokta (aynı uid) başka bir bölgeden zaten kayıtlıysa, bu bölgenin
 * kimliği regionIds'e EKLENİR (üzerine yazılmaz) - böylece iki bölge
 * çakışsa bile bir bölge silinince nokta diğer bölge için kaybolmaz.
 * @param {string} regionId
 * @param {string} category
 * @param {import('./poi-search.js').PoiResult[]} pois
 */
export async function savePois(regionId, category, pois) {
  const s = await store(STORE_POIS, 'readwrite');
  for (const poi of pois) {
    const uid = `${category}:${poi.id ?? `${poi.lat.toFixed(5)},${poi.lon.toFixed(5)}`}`;
    const existing = await promisify(s.get(uid));
    const regionIds = existing ? Array.from(new Set([...existing.regionIds, regionId])) : [regionId];
    await promisify(s.put({
      uid, category, id: poi.id ?? null, name: poi.name, brand: poi.brand ?? null,
      lat: poi.lat, lon: poi.lon, regionIds,
    }));
  }
}

/**
 * Verilen kategoride, TÜM indirilmiş bölgelerdeki noktaları döndürür
 * (mesafeye göre filtreleme/sıralama çağıran tarafta yapılır - bkz.
 * poi-search.js'teki findNearbyPoi çevrimdışı yedeği).
 * @param {string} category
 * @returns {Promise<OfflinePoi[]>}
 */
export async function listCachedPoisByCategory(category) {
  try {
    const s = await store(STORE_POIS, 'readonly');
    const index = s.index('byCategory');
    return await promisify(index.getAll(IDBKeyRange.only(category)));
  } catch {
    return [];
  }
}

/**
 * Bir bölgeyi, yalnızca ona ait noktaları ve artık hiçbir bölgenin kullanmadığı harita dosyalarını siler.
 * @param {string} regionId
 */
export async function deleteRegion(regionId) {
  await promisify((await store(STORE_REGIONS, 'readwrite')).delete(regionId));

  const poiStore = await store(STORE_POIS, 'readwrite');
  for (const poi of await promisify(poiStore.getAll())) {
    if (!poi.regionIds.includes(regionId)) continue;
    const remaining = poi.regionIds.filter((id) => id !== regionId);
    await promisify(remaining.length ? poiStore.put({ ...poi, regionIds: remaining }) : poiStore.delete(poi.uid));
  }

  const kept = await listRegions();
  const isUsed = (key) => {
    const vector = key.startsWith('v/');
    const same = kept.filter((r) => (r.format === 'vector') === (vector || key.startsWith('a/')));
    if (key.startsWith('a/')) return same.length > 0;
    const [z, x, y] = (vector ? key.slice(2) : key).split('/').map(Number);
    return same.some(({ bbox, maxZoom }) => {
      if (z > maxZoom) return false;
      const nw = lonLatToTile(bbox.north, bbox.west, z);
      const se = lonLatToTile(bbox.south, bbox.east, z);
      return x >= nw.x && x <= se.x && y >= nw.y && y <= se.y;
    });
  };
  const tileStore = await store(STORE_TILES, 'readwrite');
  const keys = await promisify(tileStore.getAllKeys());
  await new Promise((resolve, reject) => {
    tileStore.transaction.oncomplete = () => resolve();
    tileStore.transaction.onerror = () => reject(tileStore.transaction.error);
    keys.filter((key) => !isUsed(key)).forEach((key) => tileStore.delete(key));
  });
}
