// Smart Drive AI — Akaryakıt istasyon KONUMLARI statik veri üretici
//
// NEDEN: Uygulama istasyonları canlı Overpass/worker'dan arıyor; ağ engeli
// veya Overpass yoğunluğunda harita boş kalıyor. Bu script Türkiye'deki tüm
// amenity=fuel noktalarını (OSM, ODbL) haftalık olarak GitHub'a yazar; uygulama
// canlı sorgu boş dönerse bu dosyaya düşer.
//
// ÇIKTI (veri/istasyonlar/): 1°x1° karolar -> {enlem}_{boylam}.json
//   her satır: [kimlik("n123"/"w123"/"r123"), enlem, boylam, ad, marka]
//   index.json: kontrolTarihi, toplam, karo başına sayı.
// Lisans: © OpenStreetMap contributors, ODbL 1.0 (uygulamada atıf bulunmalı).

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CIKIS = path.join(__dirname, '..', 'veri', 'istasyonlar');
const UA = 'smart-drive-ai-veri/1.0 (github.com/YonetimMerkezi/arac-asistan)';
const AYNALAR = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
// Türkiye yaklaşık 36-42°K, 26-45°D. Tüm ülkeyi tek sorguda istemek Overpass'ı
// zorluyor (502/zaman aşımı); bu yüzden çıktıyla aynı 1°x1° karolar tek tek sorgulanır.
const ENLEM = [35, 41];
const BOYLAM = [25, 44];
// Denizdeki / ülke dışındaki karolar boşuna zaman kaybettirmesin (Türkiye ~35.8-42.1°K, 25.6-44.8°D).
const karoAtla = (s, w) => (s === 35 && w !== 35 && w !== 36) || (w === 25 && s !== 40);
const PARALEL = 2; // aynı anda çekilen karo sayısı
const KARO_ARASI_MS = 1500;
const EN_AZ_BEKLENEN = 8000; // OSM'de ~12.000 var; bunun altı = eksik/bozuk veri, eskisini silme.
const EN_FAZLA_BASARISIZ_KARO = 6;

const bekle = (ms) => new Promise((r) => setTimeout(r, ms));

/** Tek bir karo için istasyonları getirir; aynalar arasında dener. */
async function karoSorgula(s, w) {
  const sorgu = `[out:json][timeout:55];area(3600174737)->.a;nwr[amenity=fuel](${s},${w},${s + 1},${w + 1})(area.a);out center tags;`;
  let son;
  for (let tur = 0; tur < 1; tur++) {
    for (const ayna of AYNALAR) {
      const dc = new AbortController();
      const zt = setTimeout(() => dc.abort(), 65000);
      try {
        const r = await fetch(ayna, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
          body: `data=${encodeURIComponent(sorgu)}`,
          signal: dc.signal,
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const veri = await r.json();
        if (typeof veri.remark === 'string' && /timed out|runtime error|out of memory/i.test(veri.remark)) throw new Error(veri.remark.slice(0, 80));
        return veri.elements ?? [];
      } catch (e) {
        son = e;
        await bekle(1000);
      } finally {
        clearTimeout(zt);
      }
    }
  }
  throw new Error(`${s}_${w}: ${son?.message}`);
}

const yuvarla = (x) => Math.round(x * 1e5) / 1e5;
const dosyaOku = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf-8')); } catch { return null; } };

async function calistir() {
  fs.mkdirSync(CIKIS, { recursive: true });
  const yeniKarolar = new Map();
  const basarisiz = [];

  const isler = [];
  for (let s = ENLEM[0]; s <= ENLEM[1]; s++) for (let w = BOYLAM[0]; w <= BOYLAM[1]; w++) if (!karoAtla(s, w)) isler.push([s, w]);

  async function karoIsle([s, w]) {
    const anahtar = `${s}_${w}`;
    try {
      const satirlar = [];
      for (const el of await karoSorgula(s, w)) {
        const lat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
        const lon = typeof el.lon === 'number' ? el.lon : el.center?.lon;
        if (typeof lat !== 'number' || typeof lon !== 'number') continue;
        // Karo sınırı: bbox sorgusu kenardaki noktaları iki karoda döndürebilir; her nokta yalnız kendi karosuna yazılır.
        if (Math.floor(lat) !== s || Math.floor(lon) !== w) continue;
        const t = el.tags ?? {};
        satirlar.push([`${el.type[0]}${el.id}`, yuvarla(lat), yuvarla(lon), t.name ?? null, t.brand ?? t.operator ?? null]);
      }
      satirlar.sort((a, b) => a[0].localeCompare(b[0]));
      yeniKarolar.set(anahtar, satirlar);
      if (satirlar.length) console.log(`${anahtar}: ${satirlar.length}`);
    } catch (e) {
      console.warn(`Karo alınamadı (${e.message}); eski karo korunacak.`);
      basarisiz.push(anahtar);
      const eski = dosyaOku(path.join(CIKIS, `${anahtar}.json`));
      if (eski) yeniKarolar.set(anahtar, eski);
    }
    await bekle(KARO_ARASI_MS);
  }

  // Basit havuz: PARALEL işçi sıradaki karoyu alır.
  const sira = [...isler];
  await Promise.all(Array.from({ length: PARALEL }, async () => {
    while (sira.length) await karoIsle(sira.shift());
  }));

  let toplam = 0;
  for (const satirlar of yeniKarolar.values()) toplam += satirlar.length;
  if (basarisiz.length > EN_FAZLA_BASARISIZ_KARO || toplam < EN_AZ_BEKLENEN) {
    throw new Error(`Yetersiz veri: ${toplam} istasyon, ${basarisiz.length} karo başarısız. Dosyalar değiştirilmedi.`);
  }

  // Yalnızca başarı doğrulandıktan sonra yaz: boş/eski karoları temizle, yenileri yaz.
  const sayilar = {};
  for (const f of fs.readdirSync(CIKIS)) if (/^\d+_\d+\.json$/.test(f)) fs.rmSync(path.join(CIKIS, f));
  for (const [anahtar, satirlar] of yeniKarolar) {
    if (!satirlar.length) continue;
    fs.writeFileSync(path.join(CIKIS, `${anahtar}.json`), JSON.stringify(satirlar));
    sayilar[anahtar] = satirlar.length;
  }
  fs.writeFileSync(path.join(CIKIS, 'index.json'), JSON.stringify({
    kaynak: 'OpenStreetMap contributors (ODbL 1.0)',
    kontrolTarihi: new Date().toISOString().slice(0, 10),
    toplam,
    basarisizKaro: basarisiz,
    karolar: sayilar,
  }));
  console.log(`${toplam} istasyon, ${Object.keys(sayilar).length} karo yazıldı${basarisiz.length ? `, ${basarisiz.length} karo eskisiyle kaldı` : ''}.`);
}

calistir().catch((e) => { console.error('Hata:', e.message); process.exit(1); });
