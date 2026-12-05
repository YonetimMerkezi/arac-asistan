/**
 * tomtom-places.js
 * ---------------------------------------------------------------------------
 * TomTom Search API ile yer arama (kart gerektirmeyen, günlük ücretsiz kotalı kaynak). Türkiye işletme verisi
 * OpenStreetMap'ten kapsamlıdır. Kullanıcı Ayarlar'a kendi anahtarını girer; anahtar yalnızca cihazda durur.
 * Günlük güvenlik sınırı ücretsiz kotanın (2.500) altında tutulur.
 * ---------------------------------------------------------------------------
 */

import { logWarn } from '../core/logger.js';

const KEY_STORAGE = 'sda.tomtomKey';
const USAGE_KEY = 'sda.tomtomUsage';
const DAILY_LIMIT = 2000;
const cache = new Map();

export const TOMTOM_DAILY_LIMIT = DAILY_LIMIT;

export function getTomTomKey() {
  try { return (localStorage.getItem(KEY_STORAGE) || '').trim(); } catch { return ''; }
}

export function setTomTomKey(key) {
  try {
    const v = String(key ?? '').trim();
    if (v) localStorage.setItem(KEY_STORAGE, v); else localStorage.removeItem(KEY_STORAGE);
  } catch { /* depolama kapalı */ }
}

export const hasTomTom = () => getTomTomKey().length > 10;

function readUsage() {
  const day = new Date().toISOString().slice(0, 10);
  try {
    const v = JSON.parse(localStorage.getItem(USAGE_KEY) || 'null');
    if (v && v.day === day) return v;
  } catch { /* bozuk kayıt */ }
  return { day, n: 0 };
}

export const getTomTomUsage = () => readUsage().n;

/** Günlük sayaçtan 1 istek düşer (arama, rota ve trafik hepsi aynı kotayı kullanır); sınır dolduysa false. */
export function countRequest() {
  const u = readUsage();
  if (u.n >= DAILY_LIMIT) return false;
  u.n += 1;
  try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch { /* önemsiz */ }
  return true;
}

async function poiSearch(query, near, radiusMeters, limit) {
  const params = new URLSearchParams({ key: getTomTomKey(), countrySet: 'TR', language: 'tr-TR', limit: String(limit), typeahead: 'true' });
  if (near) { params.set('lat', near.lat.toFixed(5)); params.set('lon', near.lon.toFixed(5)); params.set('radius', String(radiusMeters)); }
  const url = `https://api.tomtom.com/search/2/search/${encodeURIComponent(query)}.json?${params}`;
  const ck = url.replace(/key=[^&]+&?/, '');
  if (cache.has(ck)) return cache.get(ck);
  if (!countRequest()) throw new Error('Günlük TomTom istek sınırına ulaşıldı');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const items = (data.results ?? []).map((r) => ({
      id: r.id ?? null,
      title: r.poi?.name ?? r.address?.freeformAddress ?? '',
      subtitle: [r.poi?.categories?.[0], r.address?.freeformAddress].filter(Boolean).join(' · '),
      lat: r.position?.lat,
      lon: r.position?.lon,
    })).filter((x) => x.title && Number.isFinite(x.lat) && Number.isFinite(x.lon));
    cache.set(ck, items);
    return items;
  } finally {
    clearTimeout(timer);
  }
}

/** Metinle yer/işletme/adres arama (en az 3 karakter); konum biliniyorsa yakınlık ağırlıklı. */
export async function tomtomSearch(query, near, limit = 8) {
  if (!hasTomTom() || String(query).trim().length < 3) return [];
  try {
    return await poiSearch(String(query).trim(), near, 50000, limit);
  } catch (error) {
    logWarn('tomtom-places', 'TomTom araması başarısız', error);
    return [];
  }
}

/** Yer türüne göre (Türkçe terim) yakındakiler. */
export async function tomtomNearby(term, lat, lon, radiusMeters, limit = 20) {
  if (!hasTomTom()) return [];
  try {
    return await poiSearch(term, { lat, lon }, Math.min(50000, radiusMeters), limit);
  } catch (error) {
    logWarn('tomtom-places', 'TomTom yakın yer araması başarısız', error);
    return [];
  }
}
