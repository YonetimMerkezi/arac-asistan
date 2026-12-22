/**
 * osm-tiles.js
 * OpenStreetMap karo adresleri ve koordinat hesabı; indirilen bölgeler ve iki harita kitaplığı da kullanır.
 */

import { getTileBlob } from './offline-region-store.js';

/** @type {string[]} Standart OpenStreetMap karo alt alan adları (round-robin). */
const TILE_SUBDOMAINS = ['a', 'b', 'c'];

/**
 * @param {number} z
 * @param {number} x
 * @returns {string} https://a.tile.openstreetmap.org/{z}/{x}/{y}.png biçiminde şablon uygular.
 */
function subdomainFor(z, x) {
  return TILE_SUBDOMAINS[(z + x) % TILE_SUBDOMAINS.length];
}

/**
 * @param {number} z
 * @param {number} x
 * @param {number} y
 * @returns {string}
 */
export function osmTileUrl(z, x, y) {
  return `https://${subdomainFor(z, x)}.tile.openstreetmap.org/${z}/${x}/${y}.png`;
}

/**
 * Bir enlem/boylam noktasının verilen zoom seviyesindeki slippy-map karo
 * koordinatını hesaplar (standart OSM formülü).
 * @param {number} lat
 * @param {number} lon
 * @param {number} z
 * @returns {{x:number, y:number}}
 */
export function lonLatToTile(lat, lon, z) {
  const x = Math.floor(((lon + 180) / 360) * 2 ** z);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * 2 ** z,
  );
  return { x, y };
}

/** MapLibre için karo protokolünün adı: "cevrimdisi://z/x/y". */
export const OFFLINE_PROTOCOL = 'cevrimdisi';

/** MapLibre protokolü: karo telefona indirildiyse oradan, değilse ağdan. */
export async function loadOfflineTile(request, abortController) {
  const [z, x, y] = request.url.replace(`${OFFLINE_PROTOCOL}://`, '').split('/').map(Number);
  const blob = await getTileBlob(z, x, y);
  if (blob) return { data: await blob.arrayBuffer() };
  const response = await fetch(osmTileUrl(z, x, y), { signal: abortController.signal });
  if (!response.ok) throw new Error(`Karo alınamadı: HTTP ${response.status}`);
  return { data: await response.arrayBuffer() };
}
