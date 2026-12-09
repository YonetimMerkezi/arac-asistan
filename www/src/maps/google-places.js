/**
 * google-places.js
 * ---------------------------------------------------------------------------
 * Google Places API (New) ile yer arama - OpenStreetMap kaynaklarının eksik kaldığı küçük işletmeler için.
 * Kullanıcı Ayarlar'a kendi API anahtarını girer (anahtar uygulama koduna/depoya YAZILMAZ, yalnızca cihazda durur).
 * Anahtar yoksa hiçbir şey yapılmaz; çağıranlar diğer kaynaklarla devam eder.
 *
 * Aynı anahtar Google rota (Routes API) ve Google haritası (Map Tiles API) için de kullanılır.
 * Anahtar kısıtı: Android uygulaması kısıtı bu istekte çalışmaz; anahtarı "Places API (New)", "Routes API" ve
 * "Map Tiles API" ile sınırlandırın (API kısıtı) - başka kısıt koymayın.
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
 * Aylık güvenlik sınırları (Google ücretsiz sınırlarının altında): Text Search ve Nearby Search (Pro) ayda
 * 5.000'er, Autocomplete ve Place Details Essentials ayda 10.000'er istek ücretsizdir. Uygulama her birini
 * %90'da keser; böylece ücret çıkmaz. Yazarken öneri (Autocomplete) oturumla yapılır ve seçilen yerin
 * konumu (Place Details, yalnızca konum/adres alanları) aynı oturumda alınır: Google oturumdaki öneri
 * isteklerini ayrıca ücretlendirmez.
 */
export const GOOGLE_LIMITS = { text: 4500, nearby: 4500, ac: 9000, details: 9000 };
/** Geriye uyum: Ayarlar'daki eski toplam sınır gösterimi. */
export const GOOGLE_MONTHLY_LIMIT = GOOGLE_LIMITS.text;
const USAGE_KEY = 'sda.googlePlacesUsage';
const cache = new Map();

function readUsage() {
  const month = new Date().toISOString().slice(0, 7);
  const empty = { month, text: 0, nearby: 0, ac: 0, details: 0 };
  try {
    const v = JSON.parse(localStorage.getItem(USAGE_KEY) || 'null');
    if (v && v.month === month) {
      // Eski kayıt biçimi ({n}: metin + yakın arama toplamı) metin aramasına sayılır.
      if (typeof v.n === 'number' && v.text === undefined) return { ...empty, text: v.n };
      return { ...empty, ...v };
    }
  } catch { /* bozuk kayıt */ }
  return empty;
}

/** Bu ay yapılan istek sayıları (Ayarlar'da gösterilir): {text, nearby, ac, details}. */
export const getGoogleUsage = () => readUsage();

function countRequest(kind) {
  const u = readUsage();
  if (u[kind] >= GOOGLE_LIMITS[kind]) return false;
  u[kind] += 1;
  try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch { /* önemsiz */ }
  return true;
}

const FIELDS = 'places.id,places.displayName,places.formattedAddress,places.shortFormattedAddress,places.location,places.primaryTypeDisplayName';

/**
 * Places API (New) isteği. Aynı sorgu önbellekten döner (tekrar ücretlendirilmesin).
 * @param {string} url
 * @param {{method?: string, body?: object, mask?: string|null, kind: string, cacheKey?: string|null, ms?: number}} options
 */
async function request(url, { method = 'POST', body = null, mask = FIELDS, kind, cacheKey = null, ms = 6000 }) {
  const ck = cacheKey ?? (url + JSON.stringify(body));
  if (cache.has(ck)) return cache.get(ck);
  if (!countRequest(kind)) throw new Error('Aylık Google istek sınırına ulaşıldı (ücret çıkmaması için durduruldu)');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const headers = { 'X-Goog-Api-Key': getGooglePlacesKey() };
    if (body) headers['Content-Type'] = 'application/json';
    if (mask) headers['X-Goog-FieldMask'] = mask;
    const response = await fetch(url, { method, signal: controller.signal, headers, body: body ? JSON.stringify(body) : undefined });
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

const post = (path, body, kind) => request(`${BASE}${path}`, { body, kind });

/* ---- Yazarken öneri oturumu ---- */

let acSession = null;
function uuid() {
  try { if (crypto?.randomUUID) return crypto.randomUUID(); } catch { /* eski WebView */ }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
/** Oturum: bir arama boyunca aynı belirteç; yer seçilince ya da 3 dk hareketsizlikte yenilenir. */
function sessionToken() {
  const now = Date.now();
  if (!acSession || now - acSession.lastUsed > 180000) acSession = { token: uuid(), lastUsed: now };
  acSession.lastUsed = now;
  return acSession.token;
}

/**
 * Yazarken öneri (Places Autocomplete, New): Google Haritalar'daki arama kutusuyla aynı kaynak - işletme, adres,
 * mahalle, cadde. Sonuçlarda koordinat YOKTUR (placeId vardır); seçilince googlePlaceLocation() ile alınır.
 * @returns {Promise<{placeId:string,title:string,subtitle:string,lat:undefined,lon:undefined,distanceKm:number|null}[]>}
 */
export async function googleAutocomplete(input, near, limit = 6) {
  const text = String(input ?? '').trim();
  if (!hasGooglePlaces() || text.length < 2) return [];
  try {
    const body = { input: text, sessionToken: sessionToken(), languageCode: 'tr', regionCode: 'tr', includedRegionCodes: ['tr'] };
    if (near) {
      body.locationBias = { circle: { center: { latitude: near.lat, longitude: near.lon }, radius: 50000 } };
      body.origin = { latitude: near.lat, longitude: near.lon };
    }
    const nearKey = near ? `${near.lat.toFixed(2)},${near.lon.toFixed(2)}` : '';
    const data = await request(`${BASE}:autocomplete`, { body, mask: null, kind: 'ac', cacheKey: `ac|${text.toLocaleLowerCase('tr-TR')}|${nearKey}` });
    return (data.suggestions ?? [])
      .map((sug) => sug.placePrediction)
      .filter((p) => p?.placeId)
      .slice(0, limit)
      .map((p) => ({
        placeId: p.placeId,
        title: p.structuredFormat?.mainText?.text ?? p.text?.text ?? '',
        subtitle: p.structuredFormat?.secondaryText?.text ?? '',
        lat: undefined,
        lon: undefined,
        distanceKm: Number.isFinite(p.distanceMeters) ? p.distanceMeters / 1000 : null,
      }))
      .filter((x) => x.title);
  } catch (error) {
    logWarn('google-places', 'Google öneri araması başarısız', error);
    return [];
  }
}

/**
 * Seçilen önerinin konumu (Place Details, yalnızca konum + adres = Essentials). Öneri oturumunu kapatır.
 * @param {string} placeId
 * @returns {Promise<{lat:number, lon:number, address:string}|null>}
 */
export async function googlePlaceLocation(placeId) {
  if (!hasGooglePlaces() || !placeId) return null;
  const token = acSession?.token;
  acSession = null;
  try {
    const qs = new URLSearchParams({ languageCode: 'tr', regionCode: 'tr' });
    if (token) qs.set('sessionToken', token);
    const data = await request(`${BASE}/${encodeURIComponent(placeId)}?${qs}`, {
      method: 'GET', mask: 'location,formattedAddress,shortFormattedAddress', kind: 'details', cacheKey: `details|${placeId}`,
    });
    const lat = data?.location?.latitude;
    const lon = data?.location?.longitude;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return { lat, lon, address: data.shortFormattedAddress ?? data.formattedAddress ?? '' };
  } catch (error) {
    logWarn('google-places', 'Seçilen yerin konumu alınamadı', error);
    return null;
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
  if (!hasGooglePlaces() || String(query).trim().length < 3) return [];
  try {
    const body = { textQuery: query, languageCode: 'tr', regionCode: 'TR', pageSize: limit };
    if (near) body.locationBias = { circle: { center: { latitude: near.lat, longitude: near.lon }, radius: 30000 } };
    const data = await post(':searchText', body, 'text');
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
    }, 'nearby');
    return (data.places ?? []).map(toItem).filter((x) => x.title && Number.isFinite(x.lat));
  } catch (error) {
    logWarn('google-places', 'Google yakın yer araması başarısız', error);
    return [];
  }
}
