/**
 * poi-search.js
 * ---------------------------------------------------------------------------
 * Yakındaki otopark, akaryakıt istasyonu, servis ve hastane aramaları.
 *
 * overpass-client.js'in paylaşılan sorgu altyapısını kullanır; her POI
 * kategorisi yalnızca kendi OSM etiket eşleşmesini tanımlar (Open/Closed
 * prensibi - yeni bir kategori eklemek CATEGORY_TAGS'e bir satır eklemektir).
 * ---------------------------------------------------------------------------
 */

import { tomtomNearby, hasTomTom } from './tomtom-places.js';
import { googleNearby, hasGooglePlaces } from './google-places.js';
import { queryNearbyTaggedNodes } from './overpass-client.js';
import { haversineDistanceKm } from '../trip/geo-utils.js';
import { listCachedPoisByCategory } from './offline-region-store.js';
import { applyStationEdits, stationRefs } from './station-brand-store.js';
import { BRAND_CATALOG, nameHasBrand } from '../core/brand-catalog.js';

/** @typedef {'parking'|'fuel'|'service'|'hospital'|'pharmacy'|'market'|'restaurant'|'cafe'|'mall'} PoiCategory */

/** @type {Record<PoiCategory, [string, string]>} Kategori -> [Overpass etiket anahtarı, değeri]. */
const CATEGORY_TAGS = {
  parking: ['amenity', 'parking'],
  fuel: ['amenity', 'fuel'],
  service: ['shop', 'car_repair'],
  hospital: ['amenity', 'hospital'],
  pharmacy: ['amenity', 'pharmacy'],
  market: ['shop', 'supermarket'],
  restaurant: ['amenity', 'restaurant'],
  cafe: ['amenity', 'cafe'],
  mall: ['shop', 'mall'],
};

/**
 * @typedef {Object} PoiResult
 * @property {number|string|null} id - OSM node id (varsa) - bir istasyonu
 *   tekil olarak tanımlamak için kullanılır (ör. kullanıcının elle marka
 *   ataması, bkz. maps/station-brand-store.js).
 * @property {string} name
 * @property {string|null} brand - OSM "brand" etiketi (varsa) - akaryakıt
 *   istasyonlarını fiyat listesindeki markayla eşleştirmek için "name"den
 *   daha güvenilirdir (ör. name="Opet Elazığ Yolu", brand="Opet").
 * @property {number} lat
 * @property {number} lon
 * @property {number} distanceKm
 * @property {boolean} [isOffline] - true ise bu sonuç CANLI ağ sorgusundan
 *   değil, daha önce "Bölge İndir" ile indirilmiş yerel önbellekten geldi
 *   (bkz. offline-region-store.js) - arayan taraf bunu kullanıcıya belirtebilir.
 */

/**
 * Verilen kategoride, konuma en yakın POI'leri döndürür (yakınlığa göre sıralı).
 *
 * Canlı ağ sorgusu boş dönerse (tipik nedeni: internet yok) SESSİZCE
 * offline-region-store.js'teki yerel önbelleğe düşülür - kullanıcı önceden
 * o bölgeyi "Bölge İndir" ile indirmişse sonuçlar yine de gösterilir (yalnızca
 * `isOffline: true` işaretlenir, arayan bunu görsel olarak belirtebilir).
 * @param {PoiCategory} category
 * @param {number} lat
 * @param {number} lon
 * @param {number} [radiusMeters=5000]
 * @param {{raw?: boolean}} [options] - raw: akaryakıtta kullanıcının ekleme/kaldırma/marka düzenlemeleri uygulanmaz.
 * @returns {Promise<PoiResult[]>}
 */
export async function findNearbyPoi(category, lat, lon, radiusMeters = 5000, { raw = false } = {}) {
  const results = await queryNearbyPoi(category, lat, lon, radiusMeters);
  return category === 'fuel' && !raw ? applyStationEdits(results, lat, lon, radiusMeters / 1000) : results;
}

async function queryNearbyPoi(category, lat, lon, radiusMeters) {
  const tagPair = CATEGORY_TAGS[category];
  if (!tagPair) return [];
  const [tagKey, tagValue] = tagPair;

  const elements = await queryNearbyTaggedNodes(lat, lon, radiusMeters, tagKey, tagValue);

  const liveResults = elements
    .filter((el) => typeof el.lat === 'number' && typeof el.lon === 'number')
    .map((el) => ({
      id: el.id ?? null,
      name: el.name ?? defaultNameFor(category),
      brand: el.brand ?? null,
      lat: el.lat,
      lon: el.lon,
      distanceKm: haversineDistanceKm(lat, lon, el.lat, el.lon),
    }))
    .sort((a, b) => a.distanceKm - b.distanceKm);

  if (liveResults.length > 0) return liveResults;

  return findCachedNearbyPoi(category, lat, lon, radiusMeters);
}

/**
 * Canlı sorgu boş döndüğünde çağrılan çevrimdışı yedek - önceden indirilmiş
 * bölgelerin POI önbelleğinde, verilen yarıçap içindeki noktaları arar.
 * @param {PoiCategory} category
 * @param {number} lat
 * @param {number} lon
 * @param {number} radiusMeters
 * @returns {Promise<PoiResult[]>}
 */
async function findCachedNearbyPoi(category, lat, lon, radiusMeters) {
  const cached = await listCachedPoisByCategory(category);
  const radiusKm = radiusMeters / 1000;

  return cached
    .map((poi) => ({
      id: poi.id,
      name: poi.name ?? defaultNameFor(category),
      brand: poi.brand ?? null,
      lat: poi.lat,
      lon: poi.lon,
      distanceKm: haversineDistanceKm(lat, lon, poi.lat, poi.lon),
      isOffline: true,
    }))
    .filter((poi) => poi.distanceKm <= radiusKm)
    .sort((a, b) => a.distanceKm - b.distanceKm);
}

/**
 * @param {PoiCategory} category
 * @returns {string}
 */
function defaultNameFor(category) {
  const names = {
    parking: 'Otopark',
    fuel: 'Akaryakıt İstasyonu',
    service: 'Oto Servis',
    hospital: 'Hastane',
    pharmacy: 'Eczane',
    market: 'Market',
    restaurant: 'Restoran',
    cafe: 'Kafe',
    mall: 'AVM',
  };
  return names[category] ?? 'Bilinmeyen Konum';
}


/** Google Places yer türü karşılıkları. */
const GOOGLE_TYPES = {
  fuel: ['gas_station'], parking: ['parking'], service: ['car_repair'], hospital: ['hospital'], pharmacy: ['pharmacy'],
  market: ['supermarket', 'grocery_store'], restaurant: ['restaurant'], cafe: ['cafe'], mall: ['shopping_mall'],
};

/** Photon (osm_tag süzgeci) ve Nominatim (sınırlı görünüm kutusu) için kategori karşılıkları. */
const ALT_SOURCE_TERMS = {
  fuel: ['amenity:fuel', 'benzin istasyonu'],
  parking: ['amenity:parking', 'otopark'],
  service: ['shop:car_repair', 'oto servis'],
  hospital: ['amenity:hospital', 'hastane'],
  pharmacy: ['amenity:pharmacy', 'eczane'],
  market: ['shop:supermarket', 'market'],
  restaurant: ['amenity:restaurant', 'restoran'],
  cafe: ['amenity:cafe', 'kafe'],
  mall: ['shop:mall', 'avm alışveriş merkezi'],
};

async function fetchJsonTimed(url, ms = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function photonCategory(category, lat, lon) {
  const [tag, term] = ALT_SOURCE_TERMS[category];
  const data = await fetchJsonTimed(`https://photon.komoot.io/api/?q=${encodeURIComponent(term)}&osm_tag=${encodeURIComponent(tag)}&lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&location_bias_scale=1&limit=20`);
  return (data.features ?? [])
    .filter((f) => (f.properties?.countrycode ?? 'TR') === 'TR' && f.properties?.name)
    .map((f) => ({ id: f.properties.osm_id ?? null, name: f.properties.name, brand: null, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }));
}

async function nominatimCategory(category, lat, lon, radiusMeters) {
  const [, term] = ALT_SOURCE_TERMS[category];
  const dLat = radiusMeters / 110540;
  const dLon = radiusMeters / (111320 * Math.cos((lat * Math.PI) / 180));
  const box = `${(lon - dLon).toFixed(4)},${(lat + dLat).toFixed(4)},${(lon + dLon).toFixed(4)},${(lat - dLat).toFixed(4)}`;
  const data = await fetchJsonTimed(`https://nominatim.openstreetmap.org/search?format=jsonv2&q=${encodeURIComponent(term)}&viewbox=${box}&bounded=1&limit=25&accept-language=tr&countrycodes=tr`, 6000);
  return data.map((r) => ({ id: r.osm_id ?? null, name: r.name || String(r.display_name ?? '').split(',')[0], brand: null, lat: parseFloat(r.lat), lon: parseFloat(r.lon) }));
}

/** Adında/etiketinde geçen bilinen marka (yoksa null). */
const knownBrand = (p) => BRAND_CATALOG.find((b) => nameHasBrand(p.brand, b.label) || nameHasBrand(p.name, b.label))?.key ?? null;
const plainName = (t) => String(t ?? '').toLocaleLowerCase('tr').replace(/[^a-z0-9ğüşıöç]/g, '');

/** FARKLI kaynaklardaki iki kayıt aynı istasyon olabilir mi? */
function mayBeSameStation(a, b, km) {
  const ba = knownBrand(a);
  const bb = knownBrand(b);
  if (ba && bb && ba !== bb) return km < 0.02; // markaları farklı: yalnızca neredeyse aynı noktadaysa (tabela değişmiş)
  if (km < 0.04) return true;
  if (ba && ba === bb) return km < 0.08;
  const na = plainName(a.name);
  const nb = plainName(b.name);
  return km < 0.08 && na.length > 2 && nb.length > 2 && (na.includes(nb) || nb.includes(na));
}

const hasRealName = (p) => Boolean(p.name) && p.name !== defaultNameFor('fuel');

/** İki kaydı tek istasyonda toplar: adı/markası eksik olan, diğerinin adını alır (marka çoğu zaman yalnızca adda yazar). */
function combineStations(a, b) {
  const named = hasRealName(a) && (knownBrand(a) || !knownBrand(b)) ? a : hasRealName(b) ? b : a;
  return { ...a, name: named.name, brand: a.brand ?? b.brand, refs: [...new Set([...a.refs, ...b.refs])] };
}

/**
 * Akaryakıt kaynaklarını birleştirir. Yolun iki yanındaki istasyonlar 60 m'den yakın olabildiğinden sabit mesafeyle
 * tekilleştirme YAPILMAZ: aynı kaynağın verdiği iki farklı kayıt iki ayrı istasyondur; kaynaklar arasında ise
 * kayıtlar en yakından başlayarak BİRE BİR eşlenir, bir kayıt iki istasyonu birden yutamaz.
 * @param {PoiResult[][]} groups - her eleman bir veri kaynağı (OSM'yi kullanan servisler tek kaynaktır)
 * @returns {PoiResult[]} her istasyonda tüm kaynak kimlikleri (`refs`)
 */
export function mergeFuelSources(groups) {
  let result = [];
  for (const group of groups) {
    const own = [];
    for (const p of group) {
      const refs = stationRefs(p);
      const at = own.findIndex((m) => {
        if (refs.some((r) => m.refs.includes(r))) return true;
        // Aynı istasyon kaynağa hem nokta hem alan olarak işlenmiş olabilir.
        const ba = knownBrand(m);
        const bb = knownBrand(p);
        return !(ba && bb && ba !== bb) && haversineDistanceKm(m.lat, m.lon, p.lat, p.lon) < 0.015;
      });
      if (at === -1) own.push({ ...p, refs: [...refs] });
      else own[at] = combineStations(own[at], { ...p, refs });
    }
    const pairs = [];
    result.forEach((a, i) => own.forEach((b, j) => {
      const km = haversineDistanceKm(a.lat, a.lon, b.lat, b.lon);
      if (km < 0.08 && mayBeSameStation(a, b, km)) pairs.push([km, i, j]);
    }));
    pairs.sort((x, y) => x[0] - y[0]);
    const usedA = new Set();
    const usedB = new Set();
    for (const [, i, j] of pairs) {
      if (usedA.has(i) || usedB.has(j)) continue;
      usedA.add(i);
      usedB.add(j);
      result[i] = combineStations(result[i], own[j]);
    }
    result = [...result, ...own.filter((_, j) => !usedB.has(j))];
  }
  return result;
}

/**
 * Kategoriye göre yakındaki yerler - ÜÇ kaynak paralel: Overpass (OSM etiketi), Photon, Nominatim.
 * Biri hata verir/boş dönerse diğerleri sonucu taşır; sonuçlar birleştirilip tekrarlar atılır, yakından uzağa sıralanır.
 * @param {PoiCategory} category
 * @param {number} lat
 * @param {number} lon
 * @param {number} [radiusMeters=8000]
 * @param {{raw?: boolean}} [options] - bkz. findNearbyPoi
 * @returns {Promise<PoiResult[]>}
 */
export async function findNearbyPlaces(category, lat, lon, radiusMeters = 8000, { raw = false } = {}) {
  if (!ALT_SOURCE_TERMS[category]) return [];
  const cap = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve([]), ms))]);
  const tag = (promise, source) => promise.then((rs) => rs.map((r) => ({ ...r, source })));
  const settled = await Promise.allSettled([
    tag(cap(queryNearbyPoi(category, lat, lon, radiusMeters), 7000), 'overpass'),
    tag(photonCategory(category, lat, lon), 'photon'),
    tag(nominatimCategory(category, lat, lon, radiusMeters), 'nominatim'),
    hasTomTom() ? tomtomNearby(ALT_SOURCE_TERMS[category][1], lat, lon, radiusMeters, category === 'fuel' ? 50 : 20).then((rs) => rs.map((r) => ({ id: r.id, name: r.title, brand: null, lat: r.lat, lon: r.lon, source: 'tomtom' }))) : Promise.resolve([]),
    hasGooglePlaces() ? googleNearby(GOOGLE_TYPES[category], lat, lon, radiusMeters).then((rs) => rs.map((r) => ({ id: r.id, name: r.title, brand: null, lat: r.lat, lon: r.lon, source: 'google' }))) : Promise.resolve([]),
  ]);
  if (category === 'fuel') {
    const [overpass, photon, nominatim, tomtom, google] = settled.map((r) => (r.status === 'fulfilled' ? r.value : [])
      .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))
      .map((p) => ({ ...p, distanceKm: p.distanceKm ?? haversineDistanceKm(lat, lon, p.lat, p.lon) }))
      .filter((p) => p.distanceKm <= (radiusMeters / 1000) * 1.3));
    const stations = mergeFuelSources([[...overpass, ...photon, ...nominatim], tomtom, google]).sort((a, b) => a.distanceKm - b.distanceKm);
    return raw ? stations : applyStationEdits(stations, lat, lon, radiusMeters / 1000);
  }
  const merged = [];
  for (const r of settled) {
    if (r.status !== 'fulfilled') continue;
    for (const p of r.value) {
      if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
      const distanceKm = p.distanceKm ?? haversineDistanceKm(lat, lon, p.lat, p.lon);
      if (distanceKm > (radiusMeters / 1000) * 1.3) continue;
      // Kaynaklar aynı yeri birkaç metre farklı/farklı adla verebilir.
      const dup = merged.some((m) => Math.abs(m.lat - p.lat) < 0.0008 && Math.abs(m.lon - p.lon) < 0.0008 && (m.name === p.name || haversineDistanceKm(m.lat, m.lon, p.lat, p.lon) < 0.03));
      if (!dup) merged.push({ ...p, distanceKm });
    }
  }
  return merged.sort((a, b) => a.distanceKm - b.distanceKm);
}
