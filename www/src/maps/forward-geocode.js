/**
 * forward-geocode.js
 * ---------------------------------------------------------------------------
 * Bir adres/yer adı metnini (ör. "Elazığ Kültür Mahallesi") koordinatlara
 * çevirir - reverse-geocode.js'in TERSİ (koordinat -> il/ilçe yerine,
 * metin -> koordinat listesi).
 *
 * Nominatim'in `/search` uç noktasını kullanır - aynı istek "Yazarken
 * öneriler" (autocomplete) için de kullanılabilir, çağıran taraf
 * (ui/components/address-search-modal.js) kendi debounce'ını uygular
 * (Nominatim kullanım politikası: saniyede en fazla 1 istek).
 * ---------------------------------------------------------------------------
 */

import { logWarn } from '../core/logger.js';
import { getLastPosition } from '../core/gps-tracker.js';
import { googleTextSearch, googleAutocomplete, hasGooglePlaces } from './google-places.js';
import { tomtomSearch, hasTomTom } from './tomtom-places.js';
import { runOverpassQuery } from './overpass-client.js';
import { haversineDistanceKm } from '../trip/geo-utils.js';

/** @type {string} Nominatim halka açık arama uç noktası. */
const NOMINATIM_SEARCH_ENDPOINT = 'https://nominatim.openstreetmap.org/search';
/** @type {string} Photon (OSM tabanlı, yazarken öneri ve konuma yakınlık ağırlığı destekler). */
const PHOTON_ENDPOINT = 'https://photon.komoot.io/api/';

/**
 * @typedef {Object} AddressSuggestion
 * @property {string} label - Görüntülenecek tam adres metni.
 * @property {string} title - Kısa ad (işletme/yer/cadde).
 * @property {string} subtitle - Mahalle/ilçe/il gibi ek bilgi.
 * @property {number} lat
 * @property {number} lon
 * @property {number|null} distanceKm - Bulunduğun konuma uzaklık (konum biliniyorsa).
 * @property {string} [placeId] - Google önerisi: koordinatı henüz yok (lat/lon tanımsız); seçilince
 *   googlePlaceLocation(placeId) ile alınır.
 */

async function fetchJson(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

const norm = (text) => String(text ?? '').toLocaleLowerCase('tr-TR').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i');

async function searchPhoton(query, limit, near) {
  const bias = near ? `&lat=${near.lat.toFixed(4)}&lon=${near.lon.toFixed(4)}&location_bias_scale=0.5` : '';
  const data = await fetchJson(`${PHOTON_ENDPOINT}?q=${encodeURIComponent(query)}&limit=${limit * 2}&bbox=25.6,35.8,44.9,42.2${bias}`);
  return (data.features ?? [])
    .filter((f) => (f.properties?.countrycode ?? 'TR') === 'TR')
    .map((f) => {
      const p = f.properties ?? {};
      const street = [p.street, p.housenumber].filter(Boolean).join(' ');
      const title = p.name ?? street ?? '';
      const subtitle = [p.name && street ? street : null, p.district ?? p.locality, p.city ?? p.county, p.state]
        .filter((x, i, arr) => x && x !== title && arr.indexOf(x) === i).join(', ');
      return { title, subtitle, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], source: 'photon' };
    })
    .filter((r) => r.title);
}

async function searchNominatim(query, limit, near) {
  const view = near ? `&viewbox=${(near.lon - 1.5).toFixed(3)},${(near.lat + 1.2).toFixed(3)},${(near.lon + 1.5).toFixed(3)},${(near.lat - 1.2).toFixed(3)}` : '';
  const data = await fetchJson(`${NOMINATIM_SEARCH_ENDPOINT}?format=jsonv2&q=${encodeURIComponent(query)}&countrycodes=tr&limit=${limit}&accept-language=tr&dedupe=1${view}`, 6000);
  return data.map((r) => {
    const parts = String(r.display_name ?? '').split(',').map((x) => x.trim());
    return { title: r.name || parts[0] || '', subtitle: parts.slice(1, 4).join(', '), lat: parseFloat(r.lat), lon: parseFloat(r.lon), source: 'nominatim' };
  });
}

/** Üçüncü kaynak: bulunduğun çevredeki (25 km) OSM işletme/yer adları (Photon'un bulamadığı küçük yerler için). */
async function searchOverpassNamed(query, near) {
  if (!near || query.length < 3) return [];
  const safe = query.replace(/[^\p{L}\p{N} ]/gu, '').trim();
  if (safe.length < 3) return [];
  const q = `[out:json][timeout:6];nwr["name"~"${safe}",i](around:25000,${near.lat.toFixed(4)},${near.lon.toFixed(4)});out center 12;`;
  const elements = await Promise.race([runOverpassQuery(q), new Promise((resolve) => setTimeout(() => resolve([]), 4500))]);
  return elements
    .map((el) => ({ title: el.tags?.name ?? '', subtitle: [el.tags?.['addr:street'], el.tags?.['addr:district'] ?? el.tags?.['addr:city']].filter(Boolean).join(', '), lat: el.lat ?? el.center?.lat, lon: el.lon ?? el.center?.lon, source: 'overpass' }))
    .filter((r) => r.title && Number.isFinite(r.lat) && Number.isFinite(r.lon));
}

/** Daha önce gidilen yerler (navigasyon ekranının "son gidilenler" kaydı) - eşleşirse listeye eklenir. */
function searchRecents(query) {
  try {
    const q = norm(query);
    return JSON.parse(localStorage.getItem('sda.nav.recents') || '[]')
      .filter((r) => norm(`${r.title} ${r.subtitle}`).includes(q))
      .map((r) => ({ title: r.title, subtitle: r.subtitle, lat: r.lat, lon: r.lon, source: 'recent' }));
  } catch {
    return [];
  }
}

/**
 * Metne uyan yer/adres önerileri. İki kaynak PARALEL sorgulanır (Photon + Nominatim), birleştirilir,
 * tekrarlar atılır ve sonuçlar (1) yazılan metne uyuma, (2) bulunduğun konuma yakınlığa göre sıralanır.
 * Biri yanıt vermezse diğeri sonucu taşır.
 * @param {string} query - En az 2 karakter.
 * @param {number} [limit=5]
 * @param {{lat:number, lon:number}|null} [nearOverride] - Verilmezse son GPS konumu kullanılır.
 * @param {((items: AddressSuggestion[]) => void)|null} [onPartial]
 * @param {{autocomplete?: boolean}} [options] - autocomplete: Google için yazarken öneri (Autocomplete) kullanılır;
 *   Google sonuçlarında koordinat olmayabilir (placeId ile çözülür). Kapalıysa Google metin araması (koordinatlı).
 * @returns {Promise<AddressSuggestion[]>}
 */
export async function searchAddress(query, limit = 5, nearOverride = null, onPartial = null, { autocomplete = false } = {}) {
  const trimmed = query.trim();
  if (trimmed.length < 2) return [];
  const pos = getLastPosition();
  const near = nearOverride ?? (pos ? { lat: pos.latitude, lon: pos.longitude } : null);

  const sources = [
    searchPhoton(trimmed, limit, near),
    searchNominatim(trimmed, limit, near),
    searchOverpassNamed(trimmed, near),
    !hasGooglePlaces() ? Promise.resolve([])
      : (autocomplete ? googleAutocomplete(trimmed, near, 8) : googleTextSearch(trimmed, near, 8)).then((rs) => rs.map((r) => ({ ...r, source: 'google' }))),
    hasTomTom() ? tomtomSearch(trimmed, near, 8).then((rs) => rs.map((r) => ({ ...r, source: 'tomtom' }))) : Promise.resolve([]),
  ];
  const collected = [...searchRecents(trimmed)];
  const q = norm(trimmed);
  const tokens = q.split(/\s+/).filter(Boolean);

  /** Toplanan sonuçları tekrarlardan arındırıp (1) metne uyum, (2) yakınlık, (3) kaynak güvenine göre sıralar. */
  const rank = () => {
    const seen = new Set();
    const scored = [];
    for (const r of collected) {
      const unresolved = Boolean(r.placeId) && !Number.isFinite(r.lat);
      if (!unresolved && (!Number.isFinite(r.lat) || !Number.isFinite(r.lon))) continue;
      const key = unresolved ? `${norm(r.title)}|${r.placeId}` : `${norm(r.title)}|${r.lat.toFixed(3)}|${r.lon.toFixed(3)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const name = norm(r.title);
      const full = norm(`${r.title} ${r.subtitle}`);
      let rel = 0;
      if (name === q) rel = 3;
      else if (name.startsWith(q)) rel = 2.5;
      else if (tokens.length && tokens.every((t) => full.includes(t))) rel = 2;
      else if (tokens.some((t) => full.includes(t))) rel = 1;
      const distanceKm = unresolved ? (r.distanceKm ?? null) : near ? haversineDistanceKm(near.lat, near.lon, r.lat, r.lon) : null;
      // Google önerileri Google Haritalar'ın kendi sıralamasıyla gelir: metin uyumu tutmasa da (kısaltma, yazım hatası) üst sıralarda kalır.
      const relBoost = r.source === 'google' && rel < 2 ? 2 : rel;
      const score = relBoost * 100 - (distanceKm === null ? 0 : Math.min(distanceKm, 800) / 6)
        + (r.source === 'recent' ? 25 : 0) + (r.source === 'google' ? 40 : 0) + (r.source === 'tomtom' ? 30 : 0);
      scored.push({ score, item: { label: [r.title, r.subtitle].filter(Boolean).join(', '), title: r.title, subtitle: r.subtitle, lat: r.lat, lon: r.lon, distanceKm, source: r.source, placeId: r.placeId } });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.item);
  };

  // Hızlı kaynak önce gösterilir: her kaynak gelir gelmez kısmi sonuç bildirilir (yavaş kaynak beklenmez).
  if (collected.length) onPartial?.(rank());
  sources.forEach((p) => p.then((rs) => { collected.push(...rs); onPartial?.(rank()); }).catch(() => {}));
  const settled = await Promise.allSettled(sources);
  if (settled.slice(0, 2).every((r) => r.status === 'rejected')) logWarn('forward-geocode', `Adres araması başarısız: "${trimmed}"`, settled[0].reason);
  return rank();
}
