/**
 * voice-commands.js
 * ---------------------------------------------------------------------------
 * Sesli komut yorumlayıcısı.
 *
 * stt.js'ten gelen tanınmış cümleleri anahtar kelimelere göre eşler ve
 * vehicle-live-data-store.js'teki (dashboard'un zaten okuduğu) güncel
 * değerlerle sesli yanıt üretir. Henüz geliştirilmemiş modüllere (yolculuk,
 * arıza kodları, navigasyon, bakım - Faz 4/5/6/7) ait komutlar dürüstçe
 * "henüz hazır değil" yanıtı verir; sahte veri UYDURULMAZ.
 * ---------------------------------------------------------------------------
 */

import { onTranscript } from './stt.js';
import { speak } from './tts.js';
import { getLivePidValue } from '../core/vehicle-live-data-store.js';
import { getLastPosition } from '../core/gps-tracker.js';
import { getFavoriteLocation } from '../maps/favorites-store.js';
import { getSpeedLimitNear } from '../maps/speed-limit-service.js';
import { navigateTo } from '../core/view-router.js';
import { findNearbyPoi } from '../maps/poi-search.js';
import { getFuelPrices } from '../maps/fuel-price-service.js';
import { reverseGeocodeIlIlce } from '../maps/reverse-geocode.js';
import { getAggregateTripStats } from '../data/trip-repository.js';
import { getNextUpcomingMaintenance } from '../maintenance/maintenance-reminder.js';
import { readDtcCodes } from '../obd/elm327.js';
import { getDtcDescription } from '../diagnostics/dtc-descriptions.js';
import { recordDtcReading } from '../data/dtc-repository.js';
import { describeGear } from '../core/gear-advisor.js';
import { launchMusicApp } from '../core/app-launcher.js';
import { logInfo } from '../core/logger.js';

/**
 * @typedef {Object} CommandRule
 * @property {string[]} keywords - Cümlede TÜMÜ geçmesi gereken anahtar kelimeler (OR grubu olarak da kullanılabilir, bkz. matches).
 * @property {(transcript: string) => string} respond - Yanıt metnini üretir.
 */

/**
 * Bir PID değerini konuşma metnine çevirir; değer yoksa/bayatsa dürüstçe
 * "şu an okunamıyor" der.
 * @param {string} pidHex
 * @param {string} label
 * @returns {string}
 */
function describePid(pidHex, label) {
  const entry = getLivePidValue(pidHex);
  if (!entry) {
    return `${label} şu anda okunamıyor.`;
  }
  return `${label} ${Math.round(entry.value)} ${entry.unit}.`;
}

/**
 * @type {string} Uyandırma kelimesi - bir cümle bu kelimeyi İÇERMİYORSA hiç
 * işlenmez (tamamen sessiz kalınır).
 *
 * NEDEN GEREKLİ: Sürekli dinleme modu, arabadaki SIRADAN KONUŞMALARI da
 * yakalayıp "tanınmış cümle" olarak işleyebiliyor (log kayıtlarında
 * "Bunlar hepsi bizim komşularım" gibi alakasız cümlelerin bile
 * tanındığı görüldü). Eşleşmeyen HER cümleye "anlayamadım" demek bu
 * yüzden çok rahatsız edici olurdu - yolcular arası her cümleye asistan
 * araya girerdi. Uyandırma kelimesi bunu çözer: yalnızca bu kelimeyi
 * İÇEREN cümleler "bana söylenmiş" sayılır; geri kalanı tamamen yok sayılır.
 */
const WAKE_WORD = 'asistan';

/** @type {string} Uyandırma kelimesiyle başlayan ama HİÇBİR komuta uymayan cümle için yanıt. */
const NOT_UNDERSTOOD_RESPONSE = 'Anlayamadım, tekrar eder misiniz?';

/** @type {{test: (t: string) => boolean, respond: () => string}[]} */
const COMMAND_RULES = [
  {
    test: (t) => t.includes('motor sıcaklığı') || t.includes('hararet'),
    respond: () => describePid('05', 'Motor sıcaklığı'),
  },
  {
    test: (t) => t.includes('yakıt') && (t.includes('ne kadar') || t.includes('seviye')),
    respond: () => describePid('2F', 'Yakıt seviyesi yüzde'),
  },
  {
    test: (t) => t.includes('akü') && t.includes('voltaj'),
    respond: () => describePid('42', 'Akü voltajı'),
  },
  {
    test: (t) => /hız (sınırı|limiti)/.test(t),
    respond: () => announceSpeedLimit(),
  },
  {
    test: (t) => t.includes('hız'),
    respond: () => describePid('0D', 'Anlık hız'),
  },
  {
    test: (t) => t.includes('vites'),
    respond: () => describeGear(),
  },
  {
    test: (t) => t.includes('motor devri') || t.includes('devir'),
    respond: () => describePid('0C', 'Motor devri'),
  },
  {
    test: (t) => t.includes('ortalama tüketim'),
    respond: () => announceAverageConsumption(),
  },
  {
    test: (t) => t.includes('arıza kod') && (t.includes('oku') || t.includes('göster')),
    respond: () => announceDtcCodes(),
  },
  {
    test: (t) => t.includes('müzik') && (t.includes('aç') || t.includes('çal') || t.includes('başlat')),
    respond: () => announceMusicAppLaunch(),
  },
  {
    test: (t) => t.includes('arıza kod') && t.includes('sil'),
    respond: () => clearDtcCodesViaVoice(),
  },
  {
    test: (t) => t.includes('eve götür') || t.includes('eve git'),
    respond: () => navigateToFavorite('home', 'Ev'),
  },
  {
    test: (t) => t.includes('akaryakıt istasyonu') || (t.includes('en yakın') && t.includes('yakıt')),
    respond: () => announceNearestFuelStation(),
  },
  {
    test: (t) => t.includes('ucuz'),
    respond: (t) => announceCheapestFuel(t),
  },
  {
    test: (t) => t.includes('bakım ne zaman') || t.includes('bakım zamanı'),
    respond: () => announceNextMaintenance(),
  },
];

/** @type {(() => void)|null} */
let unsubscribe = null;

/**
 * Sesli komut yorumlayıcısını başlatır: stt.js'in transkript akışına abone olur.
 */
export function initVoiceCommands() {
  if (unsubscribe) return; // zaten başlatılmış
  unsubscribe = onTranscript(handleTranscript);
  logInfo('voice-commands', 'Sesli komut yorumlayıcı başlatıldı');
}

/**
 * Aboneliği kaldırır (bellek sızıntısı önleme).
 */
export function disposeVoiceCommands() {
  unsubscribe?.();
  unsubscribe = null;
}

/**
 * Tek bir tanınmış cümleyi işler: eşleşen ilk kurala göre yanıt üretip seslendirir.
 * @param {string} rawTranscript
 * @param {boolean} asked - Mikrofon düğmesiyle söylendi: uyandırma kelimesi aranmaz.
 */
function handleTranscript(rawTranscript, asked) {
  const normalized = rawTranscript.toLocaleLowerCase('tr-TR').trim();

  // Uyandırma kelimesi YOKSA tamamen sessiz kalınır - sürücüler arası
  // sıradan sohbetin her cümlesi işlenmesin diye (bkz. WAKE_WORD notu).
  if (!asked && !normalized.includes(WAKE_WORD)) return;

  const rule = COMMAND_RULES.find((r) => r.test(normalized));
  if (!rule) {
    logInfo('voice-commands', `Komut eşleşmedi: "${normalized}"`);
    void speak(NOT_UNDERSTOOD_RESPONSE);
    return;
  }

  void (async () => {
    const response = await rule.respond(normalized);
    logInfo('voice-commands', `Komut eşleşti: "${normalized}" -> "${response}"`);
    void speak(response);
  })();
}

/**
 * "Beni eve/işe götür" komutu için: kayıtlı favori konuma rota özetini seslendirir.
 * Gerçek harita/rota çizimi navigasyon ekranında görünür; bu yalnızca sesli özet.
 * @param {string} favoriteId
 * @param {string} label
 * @returns {Promise<string>}
 */
async function navigateToFavorite(favoriteId, label) {
  if (!getFavoriteLocation(favoriteId)) {
    return `${label} konumu henüz kayıtlı değil. Navigasyon ekranından kaydedebilirsiniz.`;
  }
  navigateTo('navigation-drive');
  // Başarılıysa navigasyon kendi "başladı" cümlesini okur; burada tekrarlanmaz.
  const { startFavoriteNavigation } = await import('../ui/navigation-drive-view.js');
  return await startFavoriteNavigation(favoriteId) ? '' : 'Rota şu anda hesaplanamadı. Konumunuzu ve internet bağlantınızı kontrol edin.';
}

/** Ondalık sayıyı Türkçe okunacak biçimde yazar ("3,4"; nokta sıra sayısı gibi okunuyor). */
const spoken = (value, digits) => value.toFixed(digits).replace('.', ',');

/**
 * "En yakın akaryakıt istasyonu" komutu için.
 * @returns {Promise<string>}
 */
async function announceNearestFuelStation() {
  const current = getLastPosition();
  if (!current) {
    return 'Konumunuz henüz alınamadı.';
  }

  const results = await findNearbyPoi('fuel', current.latitude, current.longitude);
  if (results.length === 0) {
    return 'Yakında akaryakıt istasyonu bulunamadı.';
  }

  const nearest = results[0];
  return `En yakın akaryakıt istasyonu ${spoken(nearest.distanceKm, 1)} kilometre uzaklıkta.`;
}

/**
 * "Ortalama tüketim" komutu için: tüm tamamlanmış yolculukların toplam
 * mesafe/yakıt oranından hesaplar.
 * @returns {Promise<string>}
 */
async function announceAverageConsumption() {
  const { totalDistanceKm, totalFuelL } = await getAggregateTripStats();
  if (totalDistanceKm < 1 || totalFuelL <= 0) {
    return 'Henüz yeterli yolculuk verisi yok.';
  }

  const litersPer100Km = (totalFuelL / totalDistanceKm) * 100;
  return `Ortalama tüketiminiz 100 kilometrede ${spoken(litersPer100Km, 1)} litre.`;
}

/**
 * "Ucuz mazot/benzin" komutu için: bulunduğu il/ilçedeki TÜM dağıtıcıların
 * fiyatlarından en ucuz benzini bulup seslendirir.
 * @returns {Promise<string>}
 */
async function announceCheapestFuel(request) {
  const fuel = /mazot|motorin|dizel/.test(request) ? { key: 'motorin', label: 'motorin' }
    : /lpg|otogaz|gaz/.test(request) ? { key: 'lpg', label: 'LPG' } : { key: 'benzin', label: 'benzin' };
  const current = getLastPosition();
  if (!current) {
    return 'Konumunuz henüz alınamadı.';
  }

  const location = await reverseGeocodeIlIlce(current.latitude, current.longitude);
  if (!location) {
    return 'Bulunduğunuz il/ilçe belirlenemedi.';
  }

  const prices = await getFuelPrices(location.il, location.ilce, current.longitude);
  const withPrice = prices.filter((p) => p[fuel.key] != null);
  if (withPrice.length === 0) {
    return `${location.il} için ${fuel.label} fiyatı bulunamadı.`;
  }

  const cheapest = withPrice.reduce((min, s) => (s[fuel.key] < min[fuel.key] ? s : min));
  return `En ucuz ${fuel.label}: ${cheapest.dagitici}, litresi ${spoken(cheapest[fuel.key], 2)} lira.`;
}

/**
 * "Bakım ne zaman" komutu için.
 * @returns {Promise<string>}
 */
async function announceNextMaintenance() {
  const next = await getNextUpcomingMaintenance();
  if (!next) {
    return 'Tanımlı bir bakım kaydı bulunamadı.';
  }

  if (next.due) {
    return `${next.item.label} bakımının süresi geçti.`;
  }

  const parts = [];
  if (next.kmRemaining !== null) parts.push(`${Math.round(next.kmRemaining)} kilometre`);
  if (next.daysRemaining !== null) parts.push(`${next.daysRemaining} gün`);
  return `${next.item.label} bakımına yaklaşık ${parts.join(' veya ')} kaldı.`;
}

/**
 * "Arıza kodlarını oku" komutu için: kodları okur, geçmişe kaydeder, sesli özetler.
 * @returns {Promise<string>}
 */
async function announceDtcCodes() {
  const codes = await readDtcCodes();
  if (codes === null) return 'Arıza kodları okunamadı, araç yanıt vermiyor.';
  await recordDtcReading(codes);

  if (codes.length === 0) {
    return 'Kayıtlı arıza kodu bulunamadı.';
  }

  const summary = codes.map((code) => getDtcDescription(code).title).join(', ');
  return `${codes.length} arıza kodu bulundu: ${summary}. Detaylar Arıza Merkezi ekranında.`;
}

/**
 * "Arıza kodlarını sil" komutu için: GÜVENLİK NEDENİYLE kodları doğrudan
 * silmez - bu geri alınamaz bir işlemdir ve sürüş sırasında yanlışlıkla
 * tetiklenmemesi için Arıza Merkezi ekranındaki onay diyaloğuna yönlendirir.
 * @returns {Promise<string>}
 */
async function clearDtcCodesViaVoice() {
  return 'Arıza kodlarını silmek için Arıza Merkezi ekranından onaylamanız gerekiyor, güvenlik amacıyla bu işlem sesli komutla yapılamıyor.';
}

/** Bulunulan yolun hız sınırını okur. */
async function announceSpeedLimit() {
  const current = getLastPosition();
  const limit = current ? await getSpeedLimitNear(current.latitude, current.longitude) : null;
  return limit ? `Hız sınırı ${limit} kilometre.` : 'Bu yolun hız sınırı bilinmiyor.';
}

/**
 * "Müzik aç" komutu: yüklü ilk müzik uygulamasını (bkz. core/app-launcher.js)
 * açar. Hiçbiri yüklü değilse dürüstçe belirtir - sahte başarı iddia edilmez.
 * @returns {Promise<string>}
 */
async function announceMusicAppLaunch() {
  const result = await launchMusicApp();
  return result.ok ? `${result.label} açılıyor.` : 'Yüklü bir müzik uygulaması bulunamadı.';
}
