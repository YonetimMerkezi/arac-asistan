/**
 * google-map-tiles.js
 * ---------------------------------------------------------------------------
 * Google Map Tiles API (2D yol haritası karoları): Google Haritalar'ın güncel haritası - yeni açılan yollar,
 * kavşaklar ve bağlantılar OpenStreetMap/TomTom'dan çok daha erken görünür. Anahtar, Google yer aramasında
 * girilen AYNI anahtardır; Google Cloud'da "Map Tiles API" etkin olmalıdır.
 *
 * Oturum: karolar bir "session" belirteciyle istenir (≈2 hafta geçerli); cihazda saklanır, süresi dolunca yenilenir.
 * Ücret güvenliği: Google ayda 100.000 karo isteğini ücretsiz tutar; uygulama 90.000'de durur ve harita
 * kendiliğinden TomTom/OpenStreetMap'e döner. Anahtarda API kapalıysa 12 saat denenmez.
 * ---------------------------------------------------------------------------
 */

import { getGooglePlacesKey, hasGooglePlaces } from './google-places.js';
import { hasTomTom } from './tomtom-places.js';
import { logInfo, logWarn } from '../core/logger.js';

const SESSION_KEY = 'sda.googleTilesSession';
const USAGE_KEY = 'sda.googleTilesUsage';
const DISABLED_KEY = 'sda.googleTilesDisabledUntil';
export const GOOGLE_TILES_MONTHLY_LIMIT = 90000;
export const GOOGLE_TILES_ATTRIBUTION = '© Google · Harita verileri © Google';

function readUsage() {
  const month = new Date().toISOString().slice(0, 7);
  try {
    const v = JSON.parse(localStorage.getItem(USAGE_KEY) || 'null');
    if (v && v.month === month) return v;
  } catch { /* bozuk kayıt */ }
  return { month, n: 0 };
}

/** Bu ay istenen karo sayısı (Ayarlar'da gösterilir). */
export const getGoogleTilesUsage = () => readUsage().n;

let pendingCount = 0;
let flushTimer = null;
/** Her karo isteğinde çağrılır (yazma toplu yapılır). Sınır dolduysa false. */
export function noteGoogleTileRequest() {
  pendingCount += 1;
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      const u = readUsage();
      u.n += pendingCount;
      pendingCount = 0;
      try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch { /* önemsiz */ }
    }, 2000);
  }
  return readUsage().n + pendingCount < GOOGLE_TILES_MONTHLY_LIMIT;
}

function disabledUntil() {
  try { return Number(localStorage.getItem(DISABLED_KEY) || 0); } catch { return 0; }
}

export function getGoogleTilesProblem() {
  if (Date.now() < disabledUntil()) return 'Map Tiles API bu anahtarda etkin değil (Google Cloud > API\'ler > Map Tiles API).';
  if (readUsage().n >= GOOGLE_TILES_MONTHLY_LIMIT) return 'Aylık ücretsiz Google harita sınırı doldu; ay sonuna kadar TomTom/OpenStreetMap kullanılıyor.';
  return null;
}

/** Google haritası kullanılabilir mi (anahtar var, API kapalı değil, aylık sınır dolmadı). */
export const googleTilesAllowed = () => hasGooglePlaces() && !getGoogleTilesProblem();

/** Saklanan geçerli oturum (en az 1 saat ömrü kalmışsa); yoksa null. Senkron: harita hemen Google ile açılabilsin. */
export function getCachedGoogleTileSession() {
  try {
    const v = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (v?.session && v.key === getGooglePlacesKey() && v.expiry * 1000 - Date.now() > 3600 * 1000) return v.session;
  } catch { /* bozuk kayıt */ }
  return null;
}

let sessionInFlight = null;

/** Geçerli bir oturum belirteci döndürür (gerekirse yeni oturum açar). Başarısızsa null. */
export function ensureGoogleTileSession({ force = false } = {}) {
  if (!googleTilesAllowed()) return Promise.resolve(null);
  const cached = force ? null : getCachedGoogleTileSession();
  if (cached) return Promise.resolve(cached);
  if (sessionInFlight) return sessionInFlight;
  sessionInFlight = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const key = getGooglePlacesKey();
      const response = await fetch(`https://tile.googleapis.com/v1/createSession?key=${encodeURIComponent(key)}`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mapType: 'roadmap', language: 'tr-TR', region: 'TR', scale: 'scaleFactor2x', highDpi: true }),
      });
      if (!response.ok) {
        let detail = '';
        try { detail = (await response.json())?.error?.message ?? ''; } catch { /* gövde yok */ }
        if (response.status === 403 || /not been used|disabled|not enabled|API_KEY_SERVICE_BLOCKED/i.test(detail)) {
          try { localStorage.setItem(DISABLED_KEY, String(Date.now() + 12 * 3600 * 1000)); } catch { /* önemsiz */ }
        }
        throw new Error(`HTTP ${response.status} ${detail}`.trim());
      }
      const data = await response.json();
      const expiry = Number(data.expiry) || Math.floor(Date.now() / 1000) + 7 * 86400;
      try { localStorage.setItem(SESSION_KEY, JSON.stringify({ session: data.session, expiry, key })); } catch { /* önemsiz */ }
      logInfo('google-map-tiles', 'Google harita oturumu açıldı');
      return data.session ?? null;
    } catch (error) {
      logWarn('google-map-tiles', 'Google harita oturumu açılamadı; TomTom/OpenStreetMap kullanılacak', error);
      return null;
    } finally {
      clearTimeout(timer);
      sessionInFlight = null;
    }
  })();
  return sessionInFlight;
}

/** Karo adresi şablonu ({z}/{x}/{y}); MapLibre ve Leaflet aynı biçimi kullanır. */
export function googleTileUrlTemplate(session) {
  return `https://tile.googleapis.com/v1/2dtiles/{z}/{x}/{y}?session=${encodeURIComponent(session)}&key=${encodeURIComponent(getGooglePlacesKey())}`;
}

export const isGoogleTileUrl = (url) => String(url ?? '').startsWith('https://tile.googleapis.com/v1/2dtiles/');

/** Anahtar değişince ya da kullanıcı yeniden denemek isteyince eski oturum/kapalı işareti temizlenir. */
export function resetGoogleTilesState() {
  try { localStorage.removeItem(SESSION_KEY); localStorage.removeItem(DISABLED_KEY); } catch { /* önemsiz */ }
}

/* ---- Harita kaynağı seçimi (Navigasyon ve Harita sekmesi ORTAK) ---- */


/** Kullanıcının 🗺 düğmesiyle seçtiği kaynak (yoksa en güncel olan kullanılır). */
export const MAP_BASE_PREF_KEY = 'sda.nav.base';
/** Öncelik sırası: Google (en güncel yollar) > TomTom > OpenStreetMap. */
export const MAP_BASES = ['google', 'tomtom', 'osm'];

export function isMapBaseAvailable(base) {
  if (base === 'osm') return true;
  if (base === 'tomtom') return hasTomTom();
  if (base === 'google') return googleTilesAllowed();
  return false;
}

/** Kullanılacak harita kaynağı: seçim geçerliyse o, değilse kullanılabilen en güncel kaynak. */
export function getPreferredMapBase() {
  let pref = null;
  try { pref = localStorage.getItem(MAP_BASE_PREF_KEY); } catch { /* önemsiz */ }
  if (pref && isMapBaseAvailable(pref)) return pref;
  return MAP_BASES.find(isMapBaseAvailable);
}

/** Verilen kaynaktan sonraki kullanılabilir kaynak (yedeğe geçiş için). */
export function nextMapBase(base) {
  const i = MAP_BASES.indexOf(base);
  return MAP_BASES.slice(i + 1).find(isMapBaseAvailable) ?? 'osm';
}

export const MAP_BASE_LABELS = { google: 'Google (en güncel yollar)', tomtom: 'TomTom', osm: 'OpenStreetMap' };
