/**
 * fuel-price-service.js
 * ---------------------------------------------------------------------------
 * Sedat'ın kendi Cloudflare Worker'ından (doviz.com kazıyıcı) il/ilçe bazlı
 * akaryakıt fiyatlarını çeker. Konum -> il/ilçe dönüşümü reverse-geocode.js
 * ile yapılır (GPS'ten otomatik).
 *
 * ÖZEL DURUM - İSTANBUL: Worker'ın kaynağı (doviz.com) İstanbul'u tek il
 * olarak değil "İstanbul Avrupa"/"İstanbul Anadolu" diye iki ayrı il gibi
 * ele alıyor. reverse-geocode.js Nominatim'den düz "İstanbul" döndürürse,
 * bu dosya konumun Boğaz'ın hangi yakasında olduğunu boylama bakarak kabaca
 * tahmin edip uygun adı kullanır.
 * ---------------------------------------------------------------------------
 */

import { Preferences } from '@capacitor/preferences';
import { logWarn } from '../core/logger.js';
import { getAssignedLpgProvider } from './station-brand-store.js';

/** @type {string} Varsayılan Worker adresi (Sedat'ın "Okul AI Asistan" worker'ı). */
const DEFAULT_WORKER_ENDPOINT = 'https://okul-ai-asistan.sedonet23.workers.dev/';

/** @type {string} Kullanıcının Ayarlar'dan özel bir worker adresi girip girmediğini sakladığımız anahtar. */
const STORAGE_KEY = 'sda_fuel_worker_url';

/** @type {number} Fiyat listesini önbellekte tutma süresi (ms) - sık sık yeniden çekmemek için. */
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 dakika

/** @type {number} Worker/yedek isteği için zaman aşımı - ağ engelliyse yedeğe hızlı geçilsin diye. */
const FETCH_TIMEOUT_MS = 7000;

/** @type {number} Bu kadar günden eski fiyat verisi "eski" sayılır ve ekranda uyarılır. */
export const STALE_AFTER_DAYS = 3;

/**
 * @typedef {Object} FuelStationPrice
 * @property {string} dagitici - Marka adı (ör. "Opet", "Shell").
 * @property {number|null} benzin - TL/litre.
 * @property {number|null} motorin - TL/litre.
 * @property {number|null} lpg - TL/litre.
 * @property {string|null} tarih
 */

/** @type {{key: string, fetchedAt: number, stations: FuelStationPrice[]}|null} */
let cache = null;

/**
 * Ayarlar'da kayıtlı özel worker adresini döndürür (yoksa null).
 * @returns {Promise<string|null>}
 */
export async function getFuelWorkerUrl() {
  try {
    const { value } = await Preferences.get({ key: STORAGE_KEY });
    return value || null;
  } catch {
    return null;
  }
}

/**
 * Kullanıcının kendi worker adresini kalıcı olarak saklar.
 * @param {string} url
 * @returns {Promise<void>}
 */
export async function setFuelWorkerUrl(url) {
  await Preferences.set({ key: STORAGE_KEY, value: url });
  cache = null; // adres değiştiyse eski önbellek geçersiz.
}

/**
 * Kullanılacak worker adresini döndürür - Ayarlar'da özel bir adres
 * kayıtlıysa onu, yoksa varsayılanı kullanır.
 * @returns {Promise<string>}
 */
async function resolveWorkerEndpoint() {
  const custom = await getFuelWorkerUrl();
  return custom || DEFAULT_WORKER_ENDPOINT;
}

/**
 * İstanbul'un boylama göre Avrupa/Anadolu yakası tahminini yapar (kabaca
 * Boğaz hizasındaki 29.05 meridyeni referans alınır).
 * @param {number} lon
 * @returns {string}
 */
function istanbulSideFor(lon) {
  return lon < 29.05 ? 'İstanbul Avrupa' : 'İstanbul Anadolu';
}

/** @type {string} GitHub Actions'ın periyodik ürettiği, il bazında bölünmüş statik fiyat verisi
 * (scripts/veri-cek-akaryakit.js). Worker'a ulaşılamazsa (ör. ağda workers.dev engeli) denenir.
 * Yalnızca ihtiyaç duyulan ilin dosyası indirilir. */
const STATIC_BASE_URL = 'https://raw.githubusercontent.com/YonetimMerkezi/arac-asistan/main/veri/akaryakit/iller/';

/**
 * doviz.com'un il/ilçe adlarını URL slug'ına çevirme kuralıyla BİREBİR aynı
 * dönüşümü yapar (Türkçe karakterleri sadeleştirir, boşlukları tireye çevirir).
 * Statik JSON'daki anahtarlarla eşleşmesi için gereklidir.
 * @param {string} ad
 * @returns {string}
 */
function slugYap(ad) {
  return ad
    .toLocaleLowerCase('tr')
    .replace(/ı/g, 'i').replace(/i̇/g, 'i')
    .replace(/ğ/g, 'g').replace(/ü/g, 'u')
    .replace(/ş/g, 's').replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Zaman aşımı olan fetch - askıda kalan bir bağlantı yedeğe geçişi geciktirmesin.
 * @param {string} url
 * @param {RequestInit} [options]
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** @type {Map<string, {data: Object, fetchedAt: number}>} İl slug'ı -> statik il dosyası önbelleği. */
const ilDosyaOnbellegi = new Map();

/**
 * Bir ilin statik veri dosyasını indirir (10 dakikada bir en fazla).
 * @param {string} il
 * @returns {Promise<Object|null>} Dosya yoksa null.
 */
async function ilDosyasiniYukle(il) {
  const ilSlug = slugYap(il);
  const kayit = ilDosyaOnbellegi.get(ilSlug);
  if (kayit && Date.now() - kayit.fetchedAt < CACHE_TTL_MS) return kayit.data;

  // Zaman damgası: raw.githubusercontent'in kısa önbelleğini aşmak için 5 dakikalık dilim.
  const response = await fetchWithTimeout(`${STATIC_BASE_URL}${ilSlug}.json?t=${Math.floor(Date.now() / 300000)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Yedek JSON hatası: ${response.status}`);
  const data = await response.json();
  ilDosyaOnbellegi.set(ilSlug, { data, fetchedAt: Date.now() });
  return data;
}

/**
 * @param {Object} s - Statik dosyadaki istasyon satırı.
 * @returns {FuelStationPrice}
 */
function satiriDonustur(s) {
  return { dagitici: s.dagitici, benzin: s.benzin, motorin: s.motorin, lpg: s.lpg, tarih: s.tarih ?? null };
}

/**
 * Statik il dosyasından verilen ilçenin istasyon listesini döndürür. İlçe
 * kaydı yoksa (ya da boşsa) ilin Petrol Ofisi/Opet "özet" fiyatlarına düşer -
 * boş liste yerine en azından büyük markaların il fiyatı görünsün diye.
 * @param {string} il
 * @param {string} ilce
 * @returns {Promise<FuelStationPrice[]>}
 */
async function statikYedektenGetir(il, ilce) {
  const data = await ilDosyasiniYukle(il);
  if (!data) throw new Error(`Yedekte il yok: ${il}`);

  const ilceKaydi = data.ilceler?.[slugYap(ilce)];
  if (ilceKaydi?.istasyonlar?.length) return ilceKaydi.istasyonlar.map(satiriDonustur);

  const ozet = Object.entries(data.ozet ?? {}).map(([dagitici, o]) => ({
    dagitici, benzin: o.benzin ?? null, motorin: o.motorin ?? null, lpg: o.lpg ?? null, tarih: null,
  }));
  if (ozet.length === 0) throw new Error(`Yedekte bulunamadı: ${il}/${ilce}`);
  return ozet;
}

/**
 * Bir ilin TÜM ilçelerindeki fiyat kayıtlarını, dağıtıcı adına göre
 * tekilleştirerek (aynı dağıtıcı birden fazla ilçede varsa ilk bulunan
 * kaydı kullanarak) birleştirir. Belirli bir ilçenin fiyat listesinde
 * olmayan bir marka, "Marka Ata" listesinde yine de seçilebilsin diye
 * kullanılır - SADECE statik yedek JSON'dan (worker'ın tek-ilçe sorgusu bu
 * genişletilmiş görünümü sağlayamaz).
 * @param {string} il
 * @returns {Promise<FuelStationPrice[]>}
 */
export async function getProvinceFuelPrices(il) {
  const data = await ilDosyasiniYukle(il).catch(() => null);
  if (!data) return [];

  const birlesikMap = new Map();
  for (const ilceKaydi of Object.values(data.ilceler ?? {})) {
    for (const s of ilceKaydi.istasyonlar ?? []) {
      if (!s.dagitici || birlesikMap.has(s.dagitici)) continue;
      birlesikMap.set(s.dagitici, satiriDonustur(s));
    }
  }
  return Array.from(birlesikMap.values());
}

/**
 * Fiyat listesinin ne kadar eski olduğunu hesaplar (satırlardaki "gg.aa.yyyy" tarihlerinin en yenisine göre).
 * @param {FuelStationPrice[]} stations
 * @returns {{newest: string, ageDays: number, stale: boolean}|null} Tarih yoksa null.
 */
export function getPriceFreshness(stations) {
  let newest = null;
  for (const s of stations ?? []) {
    const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(s.tarih ?? '');
    if (!m) continue;
    const t = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])).getTime();
    if (newest === null || t > newest.time) newest = { time: t, text: s.tarih };
  }
  if (!newest) return null;
  const ageDays = Math.max(0, Math.floor((Date.now() - newest.time) / 86400000));
  return { newest: newest.text, ageDays, stale: ageDays > STALE_AFTER_DAYS };
}

/**
 * Verilen il/ilçe için akaryakıt fiyat listesini getirir (10 dakikalık önbellekle).
 * @param {string} il
 * @param {string} ilce
 * @param {number} [currentLon] - "İstanbul" düz adı gelirse yaka tahmini için gerekir.
 * @param {boolean} [forceRefresh] - true ise 10 dakikalık önbelleği yoksayıp
 *   doğrudan taze veri çeker (ör. kullanıcı elle "Fiyatları Güncelle"
 *   düğmesine bastığında - önbellek TTL'i dolmamış olsa bile).
 * @returns {Promise<FuelStationPrice[]>}
 */
export async function getFuelPrices(il, ilce, currentLon, forceRefresh = false) {
  const normalizedIl = il.toLowerCase().startsWith('i̇stanbul') || il.toLowerCase() === 'istanbul'
    ? istanbulSideFor(currentLon ?? 29.0) // boylam yoksa Avrupa yakasını varsayar
    : il;

  const cacheKey = `${normalizedIl}|${ilce}`;
  if (!forceRefresh && cache && cache.key === cacheKey && Date.now() - cache.fetchedAt < CACHE_TTL_MS) {
    return cache.stations;
  }

  // 1. KADEME: Cloudflare Worker (birincil, en güncel kaynak).
  try {
    const endpoint = await resolveWorkerEndpoint();
    const url = `${endpoint}?il=${encodeURIComponent(normalizedIl)}&ilce=${encodeURIComponent(ilce)}`;
    const response = await fetchWithTimeout(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();
    if (data.error) throw new Error(data.message ?? 'Bilinmeyen hata');

    const stations = (data.istasyonlar ?? []).map((s) => ({
      dagitici: s.dagitici,
      benzin: parseTurkishDecimal(s.benzin),
      motorin: parseTurkishDecimal(s.motorin),
      lpg: parseTurkishDecimal(s.lpg),
      tarih: s.tarih ?? null,
    }));

    // Boş liste "başarı" sayılmaz: worker'ın kaynağı (doviz.com) işaretlemeyi
    // değiştirdiyse worker hata vermeden BOŞ liste dönebilir; bu durumda yedeğe düş.
    if (!stations.some((s) => s.benzin !== null || s.motorin !== null || s.lpg !== null)) {
      throw new Error('Worker boş fiyat listesi döndürdü');
    }

    // Worker eski/yanlış veri döndürebilir (kaynağı eski kalmış olabilir; haritada LPG 35 ₺
    // görünmesinin nedeni buydu). Statik veri 3 saatte bir yenilenir ve doğrulanır:
    // en az worker kadar yeniyse onu tercih et.
    const workerTazelik = getPriceFreshness(stations);
    {
      try {
        const yedek = await statikYedektenGetir(normalizedIl, ilce);
        const yedekTazelik = getPriceFreshness(yedek);
        const yedekDahaTaze = yedekTazelik && (!workerTazelik || yedekTazelik.ageDays <= workerTazelik.ageDays);
        if (yedekDahaTaze) {
          logWarn('fuel-price-service', `Statik veri tercih edildi (worker: ${workerTazelik?.newest ?? 'tarihsiz'}): ${normalizedIl}/${ilce}`);
          cache = { key: cacheKey, fetchedAt: Date.now(), stations: yedek };
          return yedek;
        }
      } catch { /* yedek yoksa worker verisiyle devam */ }
    }

    cache = { key: cacheKey, fetchedAt: Date.now(), stations };
    return stations;
  } catch (workerHata) {
    logWarn('fuel-price-service', `Worker'dan alınamadı, statik yedek deneniyor: ${normalizedIl}/${ilce}`, workerHata);

    // 2. KADEME: Worker'a hiç ulaşılamazsa, GitHub Actions'ın periyodik
    // ürettiği statik yedek JSON'u dene (tüm il/ilçe verisini içerir).
    try {
      const stations = await statikYedektenGetir(normalizedIl, ilce);
      cache = { key: cacheKey, fetchedAt: Date.now(), stations };
      return stations;
    } catch (yedekHata) {
      logWarn('fuel-price-service', `Yakıt fiyatları alınamadı: ${normalizedIl}/${ilce}`, yedekHata);
      // 3. KADEME: İkisi de başarısızsa, cihazdaki son bilinen değere düş.
      return cache?.stations ?? [];
    }
  }
}

/**
 * @type {Record<string, string>} Marka takma adları - iki veri kaynağı
 * (OSM ve worker'ın fiyat listesi) aynı işletmeyi farklı adla anabiliyor.
 * ÖZEL DURUM: BP Türkiye 2025'te Petrol Ofisi'ne devroldu; istasyon tabela
 * dönüşümü Kasım 2026'ya kadar sürüyor - bu yüzden OSM'de hâlâ "BP" yazan
 * çoğu istasyon artık fiyat listesinde "Petrol Ofisi" olarak görünüyor.
 */
const BRAND_ALIASES = {
  bp: 'petrol ofisi',
};

/**
 * @type {Record<string, string>} Bilinen akaryakıt firmalarının LPG'yi HANGİ
 * sağlayıcıdan aldığı - istasyondaki tabela markayla (dağıtıcı) pompadan
 * çıkan LPG'nin markası FARKLI olabiliyor (ör. Total istasyonunda Milangaz
 * LPG satılıyor). Anahtar, dağıtıcı adının küçük harfe çevrilmiş, boşluksuz
 * hâlidir (brand-catalog.js'teki normalizeBrandKey ile AYNI kural - iki
 * dosya arasında marka anahtarı tutarlı kalsın diye).
 *
 * NOT: Bu tablo sadece KESİN bilinen eşlemeleri içerir. Emin olunmayan bir
 * firma için buraya tahmini bir sağlayıcı EKLENMEMELİDİR - yanlış bilgi,
 * doğru bilgi olmamasından daha kötüdür. Bilinmeyen firmalar için
 * getLpgProvider() null döner ve arayüzde "sağlayıcı bilgisi yok" gösterilir;
 * kullanıcı isterse navigation-fuel-panel.js'teki "LPG Sağlayıcı" alanından
 * elle girip station-brand-store.js'te kalıcı olarak saklayabilir.
 */
const DEFAULT_LPG_PROVIDERS = {
  total: 'Milangaz',
  opet: 'Aygaz',
};

/**
 * Bir akaryakıt firması (dağıtıcı) için LPG sağlayıcısını döndürür.
 * Önce kullanıcının station-brand-store.js'te elle girdiği özelleştirmeye
 * bakar, yoksa yukarıdaki varsayılan tabloya (KESİN bilinen firmalar için)
 * düşer. İkisi de yoksa null döner.
 * @param {string|null|undefined} dagitici - Dağıtıcı/marka adı.
 * @returns {string|null}
 */
export function getLpgProvider(dagitici) {
  if (!dagitici) return null;

  const manual = getAssignedLpgProvider(dagitici);
  if (manual) return manual;

  const key = dagitici.toLocaleLowerCase('tr').replace(/i̇/g, 'i').replace(/[^a-z0-9]/g, '');
  const exact = DEFAULT_LPG_PROVIDERS[key];
  if (exact) return exact;

  const partial = Object.keys(DEFAULT_LPG_PROVIDERS).find((k) => key.includes(k) || k.includes(key));
  return partial ? DEFAULT_LPG_PROVIDERS[partial] : null;
}

/**
 * Bir dağıtıcının LPG fiyatını çözer: firmanın KENDİ satırında bir LPG
 * fiyatı varsa (ör. Aygaz, Milangaz, Petrol Ofisi, Shell gibi kendi LPG'sini
 * raporlayan firmalar) direkt onu kullanır. Yoksa (ör. Opet, Total gibi çoğu
 * benzin/motorin bayisinin doviz.com kaynağında hiç LPG sütunu doldurulmuyor
 * - çünkü bu firmalar LPG'yi kendi adına değil bir LPG sağlayıcısı üzerinden
 * satıyor) getLpgProvider() ile bilinen sağlayıcıya bakar ve VARSA o
 * sağlayıcının kendi satırındaki fiyatı "ödünç" kullanır.
 *
 * NOT: `stations` FİLTRELENMEMİŞ bir liste olmalıdır (ör. renderRegionPriceTable
 * yalnızca benzin!=null olan satırları GÖSTERİR, ama Aygaz/Milangaz gibi saf
 * LPG firmalarının benzin'i null'dur - bu yüzden arama listeye değil, o
 * bölgenin TÜM ham fiyat kayıtlarına yapılmalıdır, yoksa sağlayıcı satırı
 * hiç bulunamaz).
 * @param {string|null|undefined} dagitici
 * @param {number|null|undefined} ownLpg - Firmanın kendi satırındaki lpg değeri.
 * @param {FuelStationPrice[]} stations - Bölgenin TAM (filtrelenmemiş) fiyat listesi.
 * @returns {{price: number|null, viaProvider: string|null}}
 */
export function resolveLpgPrice(dagitici, ownLpg, stations) {
  if (ownLpg != null) return { price: ownLpg, viaProvider: null };

  const provider = getLpgProvider(dagitici);
  if (!provider) return { price: null, viaProvider: null };

  const providerRow = matchStationByName(stations, provider);
  return providerRow?.lpg != null
    ? { price: providerRow.lpg, viaProvider: provider }
    : { price: null, viaProvider: null };
}

/**
 * Bir istasyon/marka adına (OSM POI adı veya kullanıcı girdisi) en yakın
 * eşleşen fiyat kaydını bulur - basit, büyük/küçük harf duyarsız alt dize
 * eşleşmesi (iki veri kaynağı farklı yazım kullanabiliyor, ör. "Petrol
 * Ofisi" / "PO", bu yüzden tam eşleşme aranmaz).
 * @param {FuelStationPrice[]} stations
 * @param {string} brandOrName
 * @returns {FuelStationPrice|null}
 */
export function matchStationByName(stations, brandOrName) {
  if (!brandOrName) return null;
  let needle = brandOrName.toLocaleLowerCase('tr');
  needle = BRAND_ALIASES[needle] ?? needle;

  return stations.find((s) => {
    const hay = s.dagitici.toLocaleLowerCase('tr');
    return needle.includes(hay) || hay.includes(needle);
  }) ?? null;
}

/**
 * Türkçe ondalık ayırıcılı (virgüllü) bir fiyat metnini sayıya çevirir.
 * @param {string|null} value
 * @returns {number|null}
 */
function parseTurkishDecimal(value) {
  if (!value) return null;
  const parsed = Number(value.replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}
