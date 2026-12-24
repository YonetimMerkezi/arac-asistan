/**
 * offline-vector-map.js
 * ---------------------------------------------------------------------------
 * İnternetsiz harita: OpenFreeMap vektör karoları. Yolları ve adları resim değil veri olarak taşıdığından bir ilin tamamı
 * sokak ayrıntısıyla 20 MB dolayında tutar (resim karolarla aynı alan gigabaytları bulurdu) ve 14. ölçek her yakınlıkta
 * keskin çizilir.
 *
 * Karolar "v/z/x/y", stil/yazı/simge dosyaları "a/..." anahtarıyla offline-region-store.js'te durur; harita bunları
 * "cevrimdisi://" protokolüyle okur.
 * ---------------------------------------------------------------------------
 */

import maplibregl from 'maplibre-gl';
import { getStoredItem, saveItems } from './offline-region-store.js';
import { OFFLINE_PROTOCOL, loadOfflineTile, lonLatToTile } from './osm-tiles.js';

export const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
/** İnternetsiz haritanın stil adresi; indirilmiş bölge yoksa resim karo stiline düşer. */
export const OFFLINE_STYLE_URL = `${OFFLINE_PROTOCOL}://stil`;
/** Vektör karolarının en yakın ölçeği. */
export const DETAIL_ZOOM = 14;

/** Türkçe, noktalama ve komşu dillerin harfleri. */
const GLYPH_RANGES = ['0-255', '256-511', '512-767', '768-1023', '7680-7935', '8192-8447'];

export const RASTER_STYLE = {
  version: 8,
  sources: { osm: { type: 'raster', tiles: [`${OFFLINE_PROTOCOL}://{z}/{x}/{y}`], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap' } },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
};

/** Alanı kaplayan karo sınırları, ölçek ölçek. */
function tileRanges(bbox, maxZoom) {
  return Array.from({ length: maxZoom + 1 }, (_, z) => {
    const last = 2 ** z - 1;
    const clamp = (v) => Math.min(last, Math.max(0, v));
    const nw = lonLatToTile(bbox.north, bbox.west, z);
    const se = lonLatToTile(bbox.south, bbox.east, z);
    return { z, x0: clamp(nw.x), x1: clamp(se.x), y0: clamp(nw.y), y1: clamp(se.y) };
  });
}

export const countTiles = (bbox, maxZoom) => tileRanges(bbox, maxZoom).reduce((sum, r) => sum + (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1), 0);

/** @returns {{z:number, x:number, y:number}[]} */
export function listTiles(bbox, maxZoom) {
  const tiles = [];
  for (const { z, x0, x1, y0, y1 } of tileRanges(bbox, maxZoom)) {
    for (let x = x0; x <= x1; x += 1) for (let y = y0; y <= y1; y += 1) tiles.push({ z, x, y });
  }
  return tiles;
}

async function get(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

/**
 * Stil, yazı tipleri ve simgeleri indirir.
 * @returns {Promise<string>} Güncel karo adresi şablonu.
 */
export async function downloadMapAssets() {
  const style = await (await get(STYLE_URL)).json();
  const vector = Object.entries(style.sources).find(([, source]) => source.type === 'vector');
  const tileUrl = (await (await get(vector[1].url)).json()).tiles[0];

  const fonts = new Set(style.layers.flatMap((layer) => (Array.isArray(layer.layout?.['text-font']) ? [layer.layout['text-font'].join(',')] : [])));
  const files = [];
  for (const font of fonts) {
    for (const range of GLYPH_RANGES) files.push([`a/yazi/${font}/${range}`, style.glyphs.replace('{fontstack}', encodeURIComponent(font)).replace('{range}', range)]);
  }
  for (const suffix of ['.json', '.png', '@2x.json', '@2x.png']) files.push([`a/simge${suffix}`, `${style.sprite}${suffix}`]);
  const items = await Promise.all(files.map(async ([key, url]) => ({ key, blob: await (await get(url)).blob() })));

  const offline = {
    ...style,
    glyphs: `${OFFLINE_PROTOCOL}://a/yazi/{fontstack}/{range}`,
    sprite: `${OFFLINE_PROTOCOL}://a/simge`,
    sources: { [vector[0]]: { type: 'vector', tiles: [`${OFFLINE_PROTOCOL}://v/{z}/{x}/{y}`], maxzoom: DETAIL_ZOOM, attribution: '© OpenFreeMap © OpenMapTiles © OpenStreetMap' } },
    layers: style.layers.filter((layer) => !layer.source || layer.source === vector[0]),
  };
  await saveItems([...items, { key: 'a/stil', value: offline }]);
  return tileUrl;
}

/** MapLibre protokolü: stil, vektör karo, yazı, simge ve eski resim karolar telefondan okunur. */
export async function loadOffline(request, abortController) {
  const path = decodeURIComponent(request.url.slice(OFFLINE_PROTOCOL.length + 3));
  if (path === 'stil') return { data: (await getStoredItem('a/stil'))?.value ?? RASTER_STYLE };
  if (/^\d/.test(path)) return loadOfflineTile(request, abortController);
  const blob = (await getStoredItem(path))?.blob;
  if (blob) return { data: path.endsWith('.json') ? JSON.parse(await blob.text()) : await blob.arrayBuffer() };
  // Yazı tipinde bulunmayan harf aralığı boş sayılır; aksi hâlde o karodaki bütün yazılar kaybolur.
  if (path.startsWith('a/yazi/')) return { data: new ArrayBuffer(0) };
  // 404: harita bir üst ölçeğin karosunu büyüterek gösterir.
  throw new maplibregl.AJAXError(404, 'İndirilmemiş', request.url, new Blob());
}
