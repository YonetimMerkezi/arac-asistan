/**
 * google-places.js
 * ---------------------------------------------------------------------------
 * Google Places API (New) ile yer arama - OpenStreetMap kaynaklarının eksik kaldığı küçük işletmeler için.
 * Kullanıcı Ayarlar'a kendi API anahtarını girer (anahtar uygulama koduna/depoya YAZILMAZ, yalnızca cihazda durur).
 * Anahtar yoksa hiçbir şey yapılmaz; çağıranlar diğer kaynaklarla devam eder.
 *
 * Anahtar kısıtı: Android uygulaması kısıtı bu istekte çalışmaz; anahtarı yalnızca "Places API (New)" ile
 * sınırlandırın (API kısıtı) - başka kısıt koymayın.
 * ---------------------------------------------------------------------------
 */

import { logWarn } from '../core/logger.js';

const KEY_STORAGE = 'sda.googlePlacesKey';
const BASE = 'https://places.googleapis.com/v1/places';

export function getGooglePlacesKey() {
  try { return (localStorage.getItem(KEY_STORAGE) || '').trim(); } catch { return ''; }
}

export function setGooglePlacesKey(key) {
  try {
    const v = String(key ?? '').trim();
    if (v) localStorage.setItem(KEY_STORAGE, v); else localStorage.removeItem(KEY_STORAGE);
  } catch { /* depolama kapalı */ }
}

export const hasGooglePlaces = () => getGooglePlacesKey().length > 10;

/**
 * Aylık güvenlik sınırı: Google, Text Search ve Nearby Search için her biri ayda 5.000 isteği ücretsiz tutar
 * (sonrası 1.000 istek başına yaklaşık 32 $). Uygulama TOPLAM 4.500 istekte durur; böylece ücretsiz sınır aşılmaz.
 */
const MONTHLY_LIMIT = 4500;
const USAGE_KEY = 'sda.googlePlacesUsage';
const cache = new Map();

function readUsage() {
  const month = new Date().toISOString().slice(0, 7);
  try {
    const v = JSON.parse(localStorage.getItem(USAGE_KEY) || 'null');
    if (v && v.month === month) return v;
  } catch { /* bozuk kayıt */ }
  return { month, n: 0 };
}

/** Bu ay yapılan istek sayısı (Ayarlar'da gösterilir). */
export const getGoogleUsage = () => readUsage().n;
export const GOOGLE_MONTHLY_LIMIT = MONTHLY_LIMIT;

function countRequest() {
  const u = readUsage();
  if (u.n >= MONTHLY_LIMIT) return false;
  u.n += 1;
  try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch { /* önemsiz */ }
  return true;
}

const FIELDS = 'places.id,places.displayName,places.formattedAddress,places.shortFormattedAddress,places.location,places.primaryTypeDisplayName';

async function post(path, body, ms = 6000) {
  const ck = path + JSON.stringify(body);
  if (cache.has(ck)) return cache.get(ck); // aynı sorgu tekrar ücretlendirilmesin
  if (!countRequest()) throw new Error('Aylık Google istek sınırına ulaşıldı (ücret çıkmaması için durduruldu)');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const response = await fetch(`${BASE}${path}`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': getGooglePlacesKey(), 'X-Goog-FieldMask': FIELDS },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.json())?.error?.message ?? ''; } catch { /* gövde yok */ }
      throw new Error(`HTTP ${response.status} ${detail}`.trim());
    }
    const json = await response.json();
    cache.set(ck, json);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

const toItem = (p) => ({
  id: p.id ?? null,
  title: p.displayName?.text ?? '',
  subtitle: [p.primaryTypeDisplayName?.text, p.shortFormattedAddress ?? p.formattedAddress].filter(Boolean).join(' · '),
  lat: p.location?.latitude,
  lon: p.location?.longitude,
});

/**
 * Metinle arama (işletme adı, adres, yer türü); konum biliniyorsa yakınlık ağırlıklı.
 * @returns {Promise<{id:string|null,title:string,subtitle:string,lat:number,lon:number}[]>}
 */
export async function googleTextSearch(query, near, limit = 8) {
  if (!hasGooglePlaces() || String(query).trim().length < 4) return [];
  try {
    const body = { textQuery: query, languageCode: 'tr', regionCode: 'TR', pageSize: limit };
    if (near) body.locationBias = { circle: { center: { latitude: near.lat, longitude: near.lon }, radius: 30000 } };
    const data = await post(':searchText', body);
    return (data.places ?? []).map(toItem).filter((x) => x.title && Number.isFinite(x.lat));
  } catch (error) {
    logWarn('google-places', 'Google yer araması başarısız', error);
    return [];
  }
}

/** Türe göre yakındakiler (uzaklığa göre sıralı). types: Google yer türleri (ör. ['supermarket']). */
export async function googleNearby(types, lat, lon, radiusMeters, limit = 15) {
  if (!hasGooglePlaces()) return [];
  try {
    const data = await post(':searchNearby', {
      includedTypes: types,
      maxResultCount: Math.min(20, limit),
      rankPreference: 'DISTANCE',
      languageCode: 'tr',
      regionCode: 'TR',
      locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius: Math.min(50000, radiusMeters) } },
    });
    return (data.places ?? []).map(toItem).filter((x) => x.title && Number.isFinite(x.lat));
  } catch (error) {
    logWarn('google-places', 'Google yakın yer araması başarısız', error);
    return [];
  }
}
