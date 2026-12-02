// Smart Drive AI — Akaryakıt fiyatları statik veri üretici
//
// NEDEN: Uygulama il/ilçe bazlı akaryakıt fiyatını önce Cloudflare Worker'dan
// çeker; bazı ağlarda workers.dev engelli olduğu için GitHub'daki bu statik
// veriye düşer. Bu script GitHub Actions'ta periyodik çalışır ve veriyi üretir.
//
// KAYNAKLAR:
//   1. doviz.com/akaryakit-fiyatlari  -> BİRİNCİL: tüm il/ilçe, tüm dağıtıcılar.
//   2. petrolofisi.com.tr             -> il bazlı (benzin/motorin/otogaz); tek istek.
//   3. api.opet.com.tr                -> il bazlı (benzin/motorin); ilçe ortancası.
//   2 ve 3 "ozet" olarak yazılır: (a) doviz.com bozulursa yedek, (b) doviz
//   değerlerini çapraz doğrulamak için.
//
// ÇIKTI (veri/akaryakit/):
//   index.json          il listesi + kaynak durumu + kontrol tarihi
//   iller/{ilSlug}.json o ilin tüm ilçeleri + "ozet"
//   Uygulama yalnızca ihtiyacı olan ilin dosyasını indirir (eski tek dosya 2,3 MB'tı).
//
// GÜVENLİK: Ayrıştırma başarı oranı %90'ın altındaysa (sayfa yapısı değişmiş
// demektir) eski ilçe verisi SİLİNMEZ, script hata koduyla biter (Actions
// kırmızı olur, GitHub e-posta atar). Sessizce boş veri yazılmaz.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CIKIS = path.join(__dirname, '..', 'veri', 'akaryakit');
const IL_DIZINI = path.join(CIKIS, 'iller');

const DOVIZ = 'https://www.doviz.com/akaryakit-fiyatlari';
const PO_URL = 'https://www.petrolofisi.com.tr/akaryakit-fiyatlari';
const OPET_API = 'https://api.opet.com.tr/api/fuelprices';
const ESZAMANLILIK = 5;
const ISTEKLER_ARASI_MS = 150;
const ZAMAN_ASIMI_MS = 15000;
const BASARI_ESIGI = 0.9;
const UA = 'Mozilla/5.0 (compatible; SmartDriveAI-veri/1.0; +https://github.com/YonetimMerkezi/arac-asistan)';

const gecikme = (ms) => new Promise((r) => setTimeout(r, ms));

async function getir(url, { json = false, deneme = 2 } = {}) {
  let sonHata;
  for (let i = 0; i < deneme; i++) {
    const denetleyici = new AbortController();
    const zamanlayici = setTimeout(() => denetleyici.abort(), ZAMAN_ASIMI_MS);
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: json ? 'application/json' : 'text/html' },
        redirect: 'follow',
        signal: denetleyici.signal,
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return json ? await r.json() : Buffer.from(await r.arrayBuffer()).toString('utf-8');
    } catch (e) {
      sonHata = e;
      await gecikme(800 * (i + 1));
    } finally {
      clearTimeout(zamanlayici);
    }
  }
  throw new Error(`${url}: ${sonHata?.message ?? sonHata}`);
}

async function havuz(gorevler, isleyici, eszamanlilik = ESZAMANLILIK) {
  const sonuclar = new Array(gorevler.length);
  let sonraki = 0;
  async function isci() {
    while (sonraki < gorevler.length) {
      const i = sonraki++;
      await gecikme(ISTEKLER_ARASI_MS);
      try {
        sonuclar[i] = await isleyici(gorevler[i], i);
      } catch (e) {
        sonuclar[i] = { hata: e.message };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(eszamanlilik, gorevler.length) }, isci));
  return sonuclar;
}

/** doviz.com'un il/ilçe adından URL slug'ına çevirme kuralı (uygulamadaki slugYap ile AYNI). */
export function slugYap(ad) {
  return String(ad)
    .toLocaleLowerCase('tr')
    .replace(/ı/g, 'i').replace(/i̇/g, 'i')
    .replace(/ğ/g, 'g').replace(/ü/g, 'u')
    .replace(/ş/g, 's').replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const metinTemizle = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

function sayi(str) {
  if (str == null) return null;
  const t = String(str).replace('₺', '').replace(/\s/g, '').replace(',', '.');
  if (t === '' || t === '-') return null;
  const n = parseFloat(t);
  return Number.isFinite(n) && n > 1 && n < 1000 ? n : null;
}

/** <a href="/akaryakit-fiyatlari/{slug}">Ad</a> -> Map(slug -> görünen ad). Etiketin özniteliklerini DEĞİL iç metnini alır. */
function linkleriCikar(html, onEk) {
  const kacis = onEk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<a\\b[^>]*href=["'](?:https?:\\/\\/(?:www\\.)?doviz\\.com)?\\/akaryakit-fiyatlari\\/${kacis}([a-z0-9-]+)["'][^>]*>([\\s\\S]*?)<\\/a>`, 'gi');
  const bulunan = new Map();
  let m;
  while ((m = re.exec(html)) !== null) {
    const slug = m[1];
    if (bulunan.has(slug)) continue;
    const ad = metinTemizle(m[2]);
    bulunan.set(slug, ad && ad.length < 60 ? ad : slug.charAt(0).toLocaleUpperCase('tr') + slug.slice(1));
  }
  return bulunan;
}

/**
 * doviz.com fiyat tablosu. Sınıf adlarına DEĞİL yapıya dayanır: her satırın ilk
 * hücresi dağıtıcı, sonraki 3 hücre benzin/motorin/LPG, tarih hücresinde gg.aa.yyyy.
 * (Eski sürüm <span class="ml-8"> ve <td class="time ..."> bekliyordu; doviz.com
 * işaretlemeyi değiştirince 973 ilçenin hepsi 0 sonuç verdi.)
 */
export function dovizTablosunuAyristir(html) {
  for (const tb of html.matchAll(/<tbody[^>]*>([\s\S]*?)<\/tbody>/gi)) {
    const istasyonlar = [];
    for (const satir of tb[1].split(/<tr\b[^>]*>/i).slice(1)) {
      const hucreler = [...satir.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((h) => h[1]);
      if (hucreler.length < 4) continue;
      const dagitici = metinTemizle(hucreler[0]);
      if (!dagitici) continue;
      const benzin = sayi(metinTemizle(hucreler[1]));
      const motorin = sayi(metinTemizle(hucreler[2]));
      const lpg = sayi(metinTemizle(hucreler[3]));
      const tarih = (metinTemizle(hucreler[4] ?? '').match(/\d{2}\.\d{2}\.\d{4}/) ?? [null])[0];
      if (benzin == null && motorin == null && lpg == null) continue;
      istasyonlar.push({ dagitici, benzin, motorin, lpg, tarih });
    }
    if (istasyonlar.length > 0) return istasyonlar;
  }
  return [];
}

/** Petrol Ofisi: tüm iller tek sayfada. KDV dahil (<span class="with-tax">) değerler. */
export function poAyristir(html) {
  const iller = new Map();
  for (const m of html.matchAll(/<tr\b[^>]*class="[^"]*price-row[^"]*"[^>]*data-disctrict-name="([^"]+)"[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const slug = slugYap(m[1]);
    if (iller.has(slug)) continue;
    const degerler = [...m[2].matchAll(/<span class="with-tax">([\d.,]+)<\/span>/gi)].map((x) => sayi(x[1]));
    // Sütunlar: Kurşunsuz 95, Diesel, Gazyağı, Kalorifer, Fuel Oil, Otogaz
    if (degerler.length >= 2) iller.set(slug, { benzin: degerler[0], motorin: degerler[1], lpg: degerler[5] ?? null });
  }
  return iller;
}

const ortanca = (dizi) => {
  const s = dizi.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

async function opetIlOzetleri() {
  const iller = await getir(`${OPET_API}/provinces`, { json: true });
  const sonuc = new Map();
  const yanit = await havuz(iller, async (il) => {
    const ilceler = await getir(`${OPET_API}/prices?ProvinceCode=${il.code}`, { json: true });
    const urun = (kod) => ortanca(ilceler.map((d) => d.prices?.find((p) => p.productCode === kod)?.amount ?? null));
    return { ad: il.name, benzin: urun('A100'), motorin: urun('A128') ?? urun('A121') };
  }, 3);
  for (const y of yanit) {
    if (!y || y.hata || (y.benzin == null && y.motorin == null)) continue;
    sonuc.set(slugYap(y.ad), { benzin: y.benzin, motorin: y.motorin });
  }
  return sonuc;
}

const oku = (dosya) => { try { return JSON.parse(fs.readFileSync(dosya, 'utf-8')); } catch { return null; } };
const kararli = (o) => JSON.stringify(o, (k, v) => (k === 'guncellemeZamani' || k === 'ilceGuncellemeZamani' ? undefined : v));

async function calistir() {
  const simdi = new Date().toISOString();
  const bugun = simdi.slice(0, 10);

  console.log('1/4 doviz.com il listesi...');
  const anaSayfa = await getir(DOVIZ);
  const iller = linkleriCikar(anaSayfa, '');
  // Tek segmentli linkler il; (ilçe linkleri bu regex'te "/" içerdiği için elenir.)
  console.log(`${iller.size} il bulundu.`);
  if (iller.size < 70) throw new Error(`Beklenenden az il (${iller.size}) - sayfa yapısı değişmiş olabilir.`);

  const ilSayfalari = await havuz([...iller.keys()], async (ilSlug) => ({ ilSlug, html: await getir(`${DOVIZ}/${ilSlug}`) }));
  const ilceGorevleri = [];
  const ilceAdlari = {};
  for (const k of ilSayfalari) {
    if (!k || k.hata) continue;
    const ilceler = linkleriCikar(k.html, `${k.ilSlug}/`);
    ilceAdlari[k.ilSlug] = {};
    for (const [slug, ad] of ilceler) {
      ilceAdlari[k.ilSlug][slug] = ad;
      ilceGorevleri.push({ ilSlug: k.ilSlug, ilceSlug: slug });
    }
  }
  console.log(`2/4 ${ilceGorevleri.length} ilçe taranacak...`);

  let bitti = 0;
  const hatalar = {};
  const ilceSonuc = await havuz(ilceGorevleri, async ({ ilSlug, ilceSlug }) => {
    const html = await getir(`${DOVIZ}/${ilSlug}/${ilceSlug}`);
    const istasyonlar = dovizTablosunuAyristir(html);
    if (++bitti % 100 === 0) console.log(`  ${bitti}/${ilceGorevleri.length}`);
    return { ilSlug, ilceSlug, istasyonlar };
  });

  const taranan = {};
  let basarili = 0;
  for (const r of ilceSonuc) {
    if (!r) continue;
    if (r.hata) { hatalar[r.hata] = (hatalar[r.hata] ?? 0) + 1; continue; }
    if (r.istasyonlar.length === 0) { hatalar['tablo-bos'] = (hatalar['tablo-bos'] ?? 0) + 1; continue; }
    (taranan[r.ilSlug] ??= {})[r.ilceSlug] = r.istasyonlar;
    basarili++;
  }
  const oran = ilceGorevleri.length ? basarili / ilceGorevleri.length : 0;
  const dovizTamam = oran >= BASARI_ESIGI;
  console.log(`doviz.com: ${basarili}/${ilceGorevleri.length} ilçe (%${(oran * 100).toFixed(1)}).`, Object.keys(hatalar).length ? `Hatalar: ${JSON.stringify(hatalar)}` : '');

  console.log('3/4 Petrol Ofisi ve Opet il özetleri...');
  let po = new Map(); let opet = new Map();
  try { po = poAyristir(await getir(PO_URL)); } catch (e) { console.warn('PO alınamadı:', e.message); }
  try { opet = await opetIlOzetleri(); } catch (e) { console.warn('Opet alınamadı:', e.message); }
  console.log(`PO: ${po.size} il, Opet: ${opet.size} il.`);

  // Çapraz doğrulama: doviz'deki Petrol Ofisi benzin fiyatı, PO'nun il fiyatından çok sapıyorsa uyar.
  let sapma = 0; let karsilastirilan = 0;
  for (const [ilSlug, ilceler] of Object.entries(taranan)) {
    const p = po.get(ilSlug);
    const d = Object.values(ilceler).flat().find((s) => s.dagitici === 'Petrol Ofisi')?.benzin;
    if (p?.benzin && d) { karsilastirilan++; if (Math.abs(p.benzin - d) / p.benzin > 0.05) sapma++; }
  }
  if (karsilastirilan) console.log(`Çapraz kontrol (doviz PO ↔ petrolofisi.com.tr): ${karsilastirilan} ilde ${sapma} sapma (>%5).`);

  console.log('4/4 Dosyalar yazılıyor...');
  fs.mkdirSync(IL_DIZINI, { recursive: true });
  let degisen = 0;
  const indexIller = {};
  for (const [ilSlug, ilAd] of iller) {
    const dosya = path.join(IL_DIZINI, `${ilSlug}.json`);
    const mevcut = oku(dosya);
    const ozet = {};
    if (po.has(ilSlug)) ozet['Petrol Ofisi'] = { ...po.get(ilSlug), kaynak: 'petrolofisi.com.tr' };
    if (opet.has(ilSlug)) ozet['Opet'] = { ...opet.get(ilSlug), lpg: null, kaynak: 'api.opet.com.tr' };

    const ilceler = {};
    const yeniIlceler = taranan[ilSlug] ?? {};
    for (const [ilceSlug, ilceAd] of Object.entries(ilceAdlari[ilSlug] ?? {})) {
      const eskiKayit = mevcut?.ilceler?.[ilceSlug];
      if (yeniIlceler[ilceSlug]) ilceler[ilceSlug] = { ad: ilceAd, istasyonlar: yeniIlceler[ilceSlug] };
      else if (eskiKayit) ilceler[ilceSlug] = eskiKayit; // bu turda alınamadı: eskisini koru, silme.
    }
    const yeni = {
      ad: ilAd,
      guncellemeZamani: simdi,
      ilceGuncellemeZamani: Object.keys(yeniIlceler).length ? simdi : (mevcut?.ilceGuncellemeZamani ?? null),
      ilceler,
      ozet: Object.keys(ozet).length ? ozet : (mevcut?.ozet ?? {}),
    };
    indexIller[ilSlug] = { ad: ilAd, ilceler: Object.fromEntries(Object.entries(ilceler).map(([s, v]) => [s, v.ad])) };
    if (mevcut && kararli(mevcut) === kararli(yeni)) continue; // değişmedi: dosyayı yeniden yazma (commit gürültüsü olmasın).
    if (mevcut && !Object.keys(yeniIlceler).length) yeni.ilceGuncellemeZamani = mevcut.ilceGuncellemeZamani ?? null;
    fs.writeFileSync(dosya, JSON.stringify(yeni));
    degisen++;
  }

  const index = {
    kaynak: 'doviz.com/akaryakit-fiyatlari',
    kontrolTarihi: bugun, // günde en fazla bir "değişiklik" -> depo etkinliği (zamanlanmış işin 60 gün sonra kapanmasını önler)
    durum: {
      doviz: { toplam: ilceGorevleri.length, basarili, oran: Number(oran.toFixed(3)), tamam: dovizTamam },
      petrolOfisi: po.size,
      opet: opet.size,
    },
    iller: indexIller,
  };
  const eskiIndex = oku(path.join(CIKIS, 'index.json'));
  fs.writeFileSync(path.join(CIKIS, 'index.json'), JSON.stringify(index));
  console.log(`Yazıldı: ${degisen} il dosyası değişti, index.json güncellendi (kontrol ${bugun}${eskiIndex?.kontrolTarihi === bugun ? ', aynı gün' : ''}).`);

  if (!dovizTamam) {
    console.error(`HATA: doviz.com ayrıştırma oranı %${(oran * 100).toFixed(1)} (<%${BASARI_ESIGI * 100}). Sayfa yapısı değişmiş olabilir; eski ilçe verisi korundu.`);
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  calistir().catch((e) => { console.error('Beklenmeyen hata:', e); process.exit(1); });
}
