/**
 * offline-region-download.js
 * ---------------------------------------------------------------------------
 * "Bölge İndir": seçilen alanın vektör haritasını ve o alandaki akaryakıt/hastane/otopark/servis noktalarını telefona
 * kaydeder. Noktalar bölge yeniden indirilene kadar güncellenmez; panelde kullanıcıya söylenir.
 * ---------------------------------------------------------------------------
 */

import { runOverpassQuery } from './overpass-client.js';
import { getStoredItem, saveItems, saveRegion, savePois } from './offline-region-store.js';
import { DETAIL_ZOOM, countTiles, downloadMapAssets, listTiles } from './offline-vector-map.js';
import { logInfo, logWarn } from '../core/logger.js';

/** poi-search.js'teki kategorilerle aynı eşleme. */
const CATEGORY_TAGS = {
  fuel: ['amenity', 'fuel'],
  hospital: ['amenity', 'hospital'],
  parking: ['amenity', 'parking'],
  service: ['shop', 'car_repair'],
};

/** Bir indirmede en çok karo (yaklaşık 60 MB). */
const MAX_TILE_COUNT = 25000;
/** Kırsal ağırlıklı alanda karo başına ortalama (Elazığ ilinde ölçüldü); şehirde daha büyük olur. */
const AVERAGE_TILE_BYTES = 2600;
/** Ülke ölçeğindeki karolar, yazı tipleri ve simgeler: alan ne kadar küçük olursa olsun iner. */
const BASE_BYTES = 5e6;
const CONCURRENCY = 12;
const BATCH = 24;

/**
 * Görünen alan için ne ineceği. Alan genişledikçe ayrıntı azalır: 14 sokaklar, 13 mahalle yolları, 12 ana yollar.
 * @returns {{maxZoom: number, tiles: number, bytes: number}|null} null: alan çok geniş.
 */
export function planRegion(bbox) {
  for (let maxZoom = DETAIL_ZOOM; maxZoom >= 12; maxZoom -= 1) {
    const tiles = countTiles(bbox, maxZoom);
    if (tiles <= MAX_TILE_COUNT) return { maxZoom, tiles, bytes: BASE_BYTES + tiles * AVERAGE_TILE_BYTES };
  }
  return null;
}

/**
 * Bölgeyi indirir. Yarıda kalırsa inen karolar durur; aynı alan yeniden indirilince kaldığı yerden sürer.
 * @param {Object} params
 * @param {string} params.name
 * @param {{south:number, west:number, north:number, east:number}} params.bbox
 * @param {number} params.maxZoom
 * @param {AbortSignal} params.signal
 * @param {(progress: {phase: 'tiles'|'pois', completed: number, total: number, bytes: number}) => void} params.onProgress
 * @returns {Promise<{ok: true, region: import('./offline-region-store.js').OfflineRegion}|{ok: false, error: string}>}
 */
export async function downloadRegion({ name, bbox, maxZoom, signal, onProgress }) {
  let tileUrl;
  try {
    tileUrl = await downloadMapAssets();
  } catch (error) {
    logWarn('offline-region-download', 'Harita stili indirilemedi', error);
    return { ok: false, error: 'Harita sunucusuna ulaşılamadı. İnternet bağlantınızı kontrol edip yeniden deneyin.' };
  }

  const tiles = listTiles(bbox, maxZoom);
  let cursor = 0;
  let completed = 0;
  let bytes = 0;
  let failures = 0;
  let storageError = null;
  const loadTile = async ({ z, x, y }) => {
    const key = `v/${z}/${x}/${y}`;
    const stored = await getStoredItem(key);
    if (stored?.version === tileUrl) { bytes += stored.blob.size; return null; }
    const url = tileUrl.replace('{z}', z).replace('{x}', x).replace('{y}', y);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch(url, { signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        bytes += blob.size;
        return { key, blob, version: tileUrl };
      } catch {
        if (signal.aborted) return null;
        await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
      }
    }
    failures += 1;
    return null;
  };
  const worker = async () => {
    // Art arda çok hata: bağlantı gitmiştir, kalanlar boşuna denenmez.
    while (cursor < tiles.length && !signal.aborted && !storageError && failures < 40) {
      const batch = tiles.slice(cursor, cursor + BATCH);
      cursor += batch.length;
      const items = [];
      for (const tile of batch) {
        const item = await loadTile(tile);
        if (item) items.push(item);
        completed += 1;
        onProgress({ phase: 'tiles', completed, total: tiles.length, bytes });
      }
      if (items.length) await saveItems(items).catch((error) => { storageError = error; });
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  if (storageError) {
    logWarn('offline-region-download', 'Karolar yazılamadı', storageError);
    return { ok: false, error: 'Harita telefona yazılamadı. Boş yer açıp yeniden deneyin.' };
  }
  if (signal.aborted) return { ok: false, error: 'İndirme durduruldu. Aynı alanı yeniden indirirseniz kaldığı yerden sürer.' };
  if (failures) return { ok: false, error: 'Bağlantı kesildi. Yeniden basın, kaldığı yerden sürer.' };

  onProgress({ phase: 'pois', completed: 1, total: 1, bytes });
  const id = `region-${Date.now()}`;
  /** @type {import('./offline-region-store.js').OfflineRegion} */
  const region = { id, name, bbox, format: 'vector', minZoom: 0, maxZoom, downloadedAt: Date.now(), tileCount: tiles.length, bytes, poiCount: await downloadPois(id, bbox) };
  await saveRegion(region);
  logInfo('offline-region-download', `Bölge indirildi: ${name} (${tiles.length} karo, ${Math.round(bytes / 1e6)} MB, ${region.poiCount ?? 'alınamayan'} nokta)`);
  return { ok: true, region };
}

/** Dört kategoriyi tek sorguda alır. @returns {Promise<number|null>} Nokta sayısı; sunucu yanıt vermezse null. */
async function downloadPois(regionId, { south, west, north, east }) {
  try {
    const parts = Object.values(CATEGORY_TAGS).map(([key, value]) => `nwr["${key}"="${value}"];`).join('');
    const elements = await runOverpassQuery(`[out:json][timeout:50][bbox:${south},${west},${north},${east}];(${parts});out center tags;`, { strict: true, timeoutMs: 55000 });
    let total = 0;
    for (const [category, [key, value]] of Object.entries(CATEGORY_TAGS)) {
      const pois = elements.filter((el) => el.tags?.[key] === value).map((el) => ({
        id: el.id ?? null, name: el.tags.name ?? null, brand: el.tags.brand ?? null, lat: el.lat ?? el.center?.lat, lon: el.lon ?? el.center?.lon,
      })).filter((poi) => Number.isFinite(poi.lat) && Number.isFinite(poi.lon));
      await savePois(regionId, category, pois);
      total += pois.length;
    }
    return total;
  } catch (error) {
    logWarn('offline-region-download', 'Bölgenin noktaları alınamadı', error);
    return null;
  }
}
