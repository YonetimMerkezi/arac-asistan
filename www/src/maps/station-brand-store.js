/**
 * station-brand-store.js
 * ---------------------------------------------------------------------------
 * OpenStreetMap'te "brand" etiketi eksik/belirsiz olan akaryakıt
 * istasyonları için kullanıcının haritadan ELLE atadığı marka eşlemesini
 * (OSM node id -> marka adı) kalıcı olarak saklar.
 *
 * Bu, poi-search.js'in döndürdüğü OSM verisini DEĞİŞTİRMEZ (salt okunur dış
 * kaynak) - yalnızca "bu id için kullanıcı şu markayı seçti" bilgisini ayrı
 * bir katmanda tutar. navigation-view.js, işaretçi/liste/fiyat eşleşmesi
 * yaparken önce buraya bakar, yoksa OSM'in kendi brand etiketine düşer.
 *
 * İSTASYON DÜZENLEMELERİ (kaldırma / ekleme / marka) istasyonun kaynaklardaki TÜM
 * kimliklerine bağlıdır; kimlik tanınmazsa konuma bakılır, ama kayıt anındaki komşu
 * istasyonlar bilinçli olarak dışarıda tutulur (yolun karşısındaki istasyon etkilenmez).
 *
 * AYRICA: akaryakıt firmalarının (dağıtıcı) hangi LPG sağlayıcısını
 * kullandığı bilgisinin kullanıcı ELLE düzeltmesini de burada saklar
 * (firma adı -> LPG sağlayıcı adı). Bu, istasyon bazlı DEĞİL, FİRMA bazlı
 * bir eşlemedir (ör. "Total" -> "Milangaz") - bu yüzden anahtar OSM node id
 * değil, dağıtıcı adının kendisidir. fuel-price-service.js'teki
 * DEFAULT_LPG_PROVIDERS varsayılan tabloyla aynı mantığa paralel çalışır:
 * kullanıcı burada özelleştirmişse o, yoksa varsayılan kullanılır.
 * ---------------------------------------------------------------------------
 */

import { Preferences } from '@capacitor/preferences';
import { logError } from '../core/logger.js';
import { haversineDistanceKm } from '../trip/geo-utils.js';
import { nameHasBrand } from '../core/brand-catalog.js';

/** @type {string} */
const STORAGE_KEY = 'sda_station_brand_overrides';

/** @type {string} */
const EDITS_STORAGE_KEY = 'sda_station_edits_v1';

/** Kimliği tanınmayan bir kayıt, düzenlenen istasyona bu kadar yakınsa aynı istasyon olabilir. */
const LOOSE_MATCH_KM = 0.04;
/** Aynı kaynak kaydı yeniden numaralamış olabilir: bu kadar yakındaki farklı numara yine aynı istasyondur. */
const SAME_POINT_KM = 0.02;
/** Düzenleme anında bu mesafedeki diğer istasyonlar "komşu" olarak kaydedilir; düzenleme onlara asla uygulanmaz. */
const NEIGHBOUR_KM = 0.15;

/**
 * @typedef {Object} StationEdit
 * @property {number} lat
 * @property {number} lon
 * @property {'hidden'|'added'|'brand'} kind - kaldırıldı / kullanıcı ekledi / yalnızca markası düzeltildi
 * @property {string|null} brand
 * @property {string} name
 * @property {string[]} refs - istasyonun kaynaklardaki kimlikleri ("osm:123", "tomtom:abc")
 * @property {[number, number][]} near - komşu istasyonların konumları ([lat, lon]), ör. yolun karşısındaki
 */

/** @type {StationEdit[]} */
let edits = [];

/** Kaynaklardan gelen son istasyon listesi: düzenleme anında komşuları bulmak için. */
let lastSeen = [];

/** @type {Set<() => void>} */
const editListeners = new Set();

/** @type {string} */
const LPG_PROVIDER_STORAGE_KEY = 'sda_lpg_provider_overrides';

/** @type {string} */
const PRICE_STORAGE_KEY = 'sda_station_price_overrides';

/** @type {Record<string, {benzin: number|null, motorin: number|null, lpg: number|null, at: number}>} Konum anahtarı -> elle girilen fiyatlar. */
let priceOverrides = {};

/** @type {Record<string, string>} OSM node id (string) -> marka adı. */
let overrides = {};

/** @type {Record<string, string>} Dağıtıcı adı -> kullanıcının elle girdiği LPG sağlayıcı adı. */
let lpgProviderOverrides = {};

/**
 * Kayıtlı eşlemeleri yükler. Uygulama açılışında bir kez çağrılmalıdır.
 * @returns {Promise<void>}
 */
export async function initStationBrandStore() {
  try {
    const { value } = await Preferences.get({ key: STORAGE_KEY });
    overrides = value ? JSON.parse(value) : {};
  } catch (error) {
    logError('station-brand-store', 'İstasyon marka eşlemeleri okunamadı', error);
    overrides = {};
  }

  try {
    const { value } = await Preferences.get({ key: EDITS_STORAGE_KEY });
    const list = value ? JSON.parse(value) : [];
    edits = Array.isArray(list) ? list : [];
  } catch (error) {
    logError('station-brand-store', 'İstasyon düzenlemeleri okunamadı', error);
    edits = [];
  }

  try {
    const { value } = await Preferences.get({ key: PRICE_STORAGE_KEY });
    priceOverrides = value ? JSON.parse(value) : {};
  } catch (error) {
    logError('station-brand-store', 'Elle girilen istasyon fiyatları okunamadı', error);
    priceOverrides = {};
  }

  try {
    const { value } = await Preferences.get({ key: LPG_PROVIDER_STORAGE_KEY });
    lpgProviderOverrides = value ? JSON.parse(value) : {};
  } catch (error) {
    logError('station-brand-store', 'LPG sağlayıcı eşlemeleri okunamadı', error);
    lpgProviderOverrides = {};
  }
}

/** Düzenlemeler değişince çağrılır (haritalar ve listeler yenilensin diye). */
export function onStationEditsChange(callback) {
  editListeners.add(callback);
  return () => editListeners.delete(callback);
}

const sourceFamily = (source) => (source === 'tomtom' || source === 'google' ? source : 'osm');

/**
 * İstasyonun kaynaklardaki kimlikleri. Birden çok kaynaktan birleştirilmişse hepsi.
 * @param {{refs?: string[], source?: string, id?: number|string|null}} poi
 * @returns {string[]}
 */
export function stationRefs(poi) {
  if (poi.refs) return poi.refs;
  return poi.id !== null && poi.id !== undefined ? [`${sourceFamily(poi.source)}:${poi.id}`] : [];
}

/** Düzenleme kaydı bu istasyona mı ait? Kesin kimlik eşleşmesi 0, konumdan tahmin km cinsinden mesafe, değilse null. */
function editMatch(edit, poi) {
  const refs = stationRefs(poi);
  if (refs.some((r) => edit.refs.includes(r))) return 0;
  const d = haversineDistanceKm(edit.lat, edit.lon, poi.lat, poi.lon);
  if (d > LOOSE_MATCH_KM) return null;
  // Aynı kaynakta başka numarası varsa başka istasyondur (yolun karşısı gibi).
  const families = new Set(edit.refs.map((r) => r.split(':')[0]));
  if (d > SAME_POINT_KM && refs.some((r) => families.has(r.split(':')[0]))) return null;
  if (edit.near.some(([lat, lon]) => haversineDistanceKm(lat, lon, poi.lat, poi.lon) <= d)) return null;
  return d;
}

/** Bu istasyona ait düzenleme kaydı (yoksa null). */
function findEditOf(poi, kinds) {
  if (poi.added) return edits.find((e) => e.kind === 'added' && e.lat === poi.lat && e.lon === poi.lon) ?? null;
  let best = null;
  let bestD = Infinity;
  for (const e of edits) {
    if (!kinds.includes(e.kind)) continue;
    const d = editMatch(e, poi);
    if (d !== null && d < bestD) { best = e; bestD = d; }
  }
  return best;
}

/** Yeni düzenleme kaydı: istasyonun kimlikleri ve komşularıyla birlikte. */
function makeEdit(poi, kind, brand, name) {
  const refs = stationRefs(poi);
  const others = [...lastSeen.filter((s) => !stationRefs(s).some((r) => refs.includes(r))), ...edits.filter((e) => e.kind === 'added')];
  const near = others
    .filter((s) => !(s.lat === poi.lat && s.lon === poi.lon) && haversineDistanceKm(s.lat, s.lon, poi.lat, poi.lon) < NEIGHBOUR_KM)
    .map((s) => [s.lat, s.lon]);
  return { lat: poi.lat, lon: poi.lon, kind, brand: brand ?? null, name: name ?? '', refs, near };
}

async function saveEdits(next) {
  edits = next;
  editListeners.forEach((fn) => { try { fn(); } catch (error) { logError('station-brand-store', 'Dinleyici hatası', error); } });
  try {
    await Preferences.set({ key: EDITS_STORAGE_KEY, value: JSON.stringify(edits) });
  } catch (error) {
    logError('station-brand-store', 'İstasyon düzenlemeleri kaydedilemedi', error);
  }
}

/**
 * Kullanıcının bu istasyon için elle seçtiği marka (yoksa null).
 * @param {{id?: number|string|null, lat: number, lon: number}} poi
 * @returns {string|null}
 */
export function getAssignedBrand(poi) {
  const edit = findEditOf(poi, ['brand']);
  if (edit?.brand) return edit.brand;
  return poi.id !== null && poi.id !== undefined ? overrides[String(poi.id)] ?? null : null;
}

/**
 * Bir istasyonun markasını değiştirir ve kalıcı olarak saklar.
 * @param {{lat: number, lon: number, name?: string}} poi
 * @param {string} brand
 * @returns {Promise<void>}
 */
export async function assignBrand(poi, brand) {
  if (!brand) return;
  const old = findEditOf(poi, ['brand']);
  const next = old
    ? { ...old, brand, name: old.kind === 'added' ? brand : old.name }
    : makeEdit(poi, 'brand', brand, poi.name);
  await saveEdits([...edits.filter((e) => e !== old), next]);
}

/**
 * Artık yerinde olmayan istasyonu haritadan kaldırır; yalnızca bu istasyonu etkiler, yanındakine dokunmaz.
 * Kullanıcının kendi eklediği istasyonsa kaydı siler.
 * @param {{lat: number, lon: number, name?: string, brand?: string|null, added?: boolean}} poi
 * @returns {Promise<() => Promise<void>>} geri alma işlevi
 */
export async function removeStation(poi) {
  const before = edits;
  const own = findEditOf(poi, ['brand']);
  const rest = edits.filter((e) => e !== own);
  await saveEdits(poi.added ? rest : [...rest, makeEdit(poi, 'hidden', poi.brand, poi.name)]);
  return () => saveEdits(before);
}

/**
 * Kaynaklarda olmayan bir istasyonu ekler; yakındaki diğer istasyonlar olduğu gibi kalır.
 * @param {{lat: number, lon: number, brand: string}} station
 * @returns {Promise<void>}
 */
export async function addStation({ lat, lon, brand }) {
  await saveEdits([...edits, makeEdit({ lat, lon }, 'added', brand, brand)]);
}

/** Dokunulan noktada kullanıcının kaldırdığı en yakın istasyon (60 m içinde). */
export function getRemovedStationNear(lat, lon) {
  const dist = (e) => haversineDistanceKm(lat, lon, e.lat, e.lon);
  return edits.filter((e) => e.kind === 'hidden' && dist(e) < 0.06).sort((a, b) => dist(a) - dist(b))[0] ?? null;
}

/** Kaldırılan istasyonu geri getirir. */
export const restoreStation = (edit) => saveEdits(edits.filter((e) => e !== edit));

/**
 * Haritanın kendi benzinlik simgelerinin gizleneceği noktalar (kaldırılan ya da düzeltilenler). Yarıçap, en yakın
 * komşunun yarı yolunu geçmez: karşıdaki istasyonun simgesi gizlenmez.
 * @returns {{lat: number, lon: number, radiusM: number}[]}
 */
export function getEditedStationPoints() {
  return edits.map((e) => ({
    lat: e.lat,
    lon: e.lon,
    radiusM: Math.min(45, ...e.near.map(([lat, lon]) => (haversineDistanceKm(lat, lon, e.lat, e.lon) * 1000) / 2)),
  }));
}

/** Kaynak kaydı, kullanıcının eklediği istasyonun sonradan kaynağa girmiş hâli mi? */
function isSameAsAdded(poi, added) {
  const d = haversineDistanceKm(poi.lat, poi.lon, added.lat, added.lon);
  if (added.near.some(([lat, lon]) => haversineDistanceKm(lat, lon, poi.lat, poi.lon) <= Math.min(d, SAME_POINT_KM))) return false;
  return d < SAME_POINT_KM || (d < 0.06 && nameHasBrand(poi.brand || poi.name, added.brand));
}

/**
 * Kaynaklardan gelen istasyon listesine kullanıcının düzenlemelerini uygular: kaldırılanlar atılır,
 * eklenenler katılır, düzeltilen marka ve ad işlenir. Her düzenleme EN ÇOK BİR istasyona uygulanır
 * (kimliği tutan; yoksa en yakın aday), yan yana iki istasyon birbirinden etkilenmez.
 * @param {import('./poi-search.js').PoiResult[]} stations
 * @param {number} lat
 * @param {number} lon
 * @param {number} radiusKm
 * @returns {import('./poi-search.js').PoiResult[]}
 */
export function applyStationEdits(stations, lat, lon, radiusKm) {
  const source = stations.filter((s) => !s.added);
  if (source.length) lastSeen = source;
  const added = edits.filter((e) => e.kind === 'added');
  const hidden = new Set();
  for (const e of edits) {
    if (e.kind !== 'hidden') continue;
    let best = null;
    let bestD = Infinity;
    for (const s of source) {
      const d = editMatch(e, s);
      if (d === 0) hidden.add(s);
      if (d !== null && d < bestD) { best = s; bestD = d; }
    }
    if (best) hidden.add(best);
  }
  const list = source.filter((s) => !hidden.has(s) && !added.some((e) => isSameAsAdded(s, e))).map((s) => {
    const brand = getAssignedBrand(s);
    return brand ? { ...s, brand, name: nameHasBrand(s.name, brand) ? s.name : brand } : s;
  });
  for (const e of added) {
    const distanceKm = haversineDistanceKm(lat, lon, e.lat, e.lon);
    if (distanceKm <= radiusKm) list.push({ id: null, name: e.name, brand: e.brand, lat: e.lat, lon: e.lon, distanceKm, added: true });
  }
  return list.sort((x, y) => x.distanceKm - y.distanceKm);
}

/**
 * Kullanıcının bir akaryakıt firması (dağıtıcı) için elle girdiği LPG
 * sağlayıcısını döndürür (yoksa null - bu durumda çağıran taraf
 * fuel-price-service.js'teki varsayılan tabloya düşmelidir).
 * @param {string} brandName - Dağıtıcı adı (ör. "Total", "Opet").
 * @returns {string|null}
 */
export function getAssignedLpgProvider(brandName) {
  if (!brandName) return null;
  return lpgProviderOverrides[normalizeBrandForKey(brandName)] ?? null;
}

/**
 * Bir firma için LPG sağlayıcısını elle atar (veya boş geçilirse
 * ataması kaldırılıp varsayılana dönülür) ve kalıcı olarak saklar.
 * @param {string} brandName
 * @param {string|null} providerName
 * @returns {Promise<void>}
 */
export async function assignLpgProvider(brandName, providerName) {
  if (!brandName) return;
  const key = normalizeBrandForKey(brandName);
  if (providerName) {
    lpgProviderOverrides = { ...lpgProviderOverrides, [key]: providerName };
  } else {
    const { [key]: _removed, ...rest } = lpgProviderOverrides;
    lpgProviderOverrides = rest;
  }
  try {
    await Preferences.set({ key: LPG_PROVIDER_STORAGE_KEY, value: JSON.stringify(lpgProviderOverrides) });
  } catch (error) {
    logError('station-brand-store', 'LPG sağlayıcı ataması kaydedilemedi', error);
  }
}

/**
 * Dağıtıcı adını LPG sağlayıcı eşleme anahtarı için normalize eder
 * (büyük/küçük harf ve baştaki/sondaki boşluk farkları aynı firmayı farklı
 * anahtar altında saklamasın diye).
 * @param {string} brandName
 * @returns {string}
 */
function normalizeBrandForKey(brandName) {
  return brandName.trim().toLocaleLowerCase('tr');
}


/** Aynı istasyonu farklı kaynaklar birkaç metre farklı verebilir: ~11 m'lik koordinat karesi anahtar olur. */
const priceKey = (poi) => `${Number(poi.lat).toFixed(4)},${Number(poi.lon).toFixed(4)}`;

/**
 * Kullanıcının bu istasyon için ELLE girdiği fiyatlar (yoksa null). Liste fiyatının önüne geçer.
 * @param {{lat: number, lon: number}} poi
 * @returns {{benzin: number|null, motorin: number|null, lpg: number|null, at: number}|null}
 */
export function getStationPrice(poi) {
  if (!poi || !Number.isFinite(Number(poi.lat))) return null;
  return priceOverrides[priceKey(poi)] ?? null;
}

/**
 * İstasyonun fiyatlarını elle kaydeder; üçü de boşsa kaydı siler.
 * @param {{lat: number, lon: number}} poi
 * @param {{benzin?: number|null, motorin?: number|null, lpg?: number|null}} prices
 * @returns {Promise<void>}
 */
export async function setStationPrice(poi, prices) {
  const key = priceKey(poi);
  const clean = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null);
  const entry = { benzin: clean(prices.benzin), motorin: clean(prices.motorin), lpg: clean(prices.lpg), at: Date.now() };
  if (entry.benzin === null && entry.motorin === null && entry.lpg === null) {
    const { [key]: _removed, ...rest } = priceOverrides;
    priceOverrides = rest;
  } else {
    priceOverrides = { ...priceOverrides, [key]: entry };
  }
  try {
    await Preferences.set({ key: PRICE_STORAGE_KEY, value: JSON.stringify(priceOverrides) });
  } catch (error) {
    logError('station-brand-store', 'Elle girilen istasyon fiyatı kaydedilemedi', error);
  }
}
