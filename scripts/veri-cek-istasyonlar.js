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

const TOPLAM_SURE_MS = 22 * 60 * 1000; // bu süre dolunca kalan karolar sonraki çalışmaya kalır
const SUPHELI_DUSUS_ORANI = 0.5; // yeni karo eskisinin yarısından azsa (eski >= 10) yazılmaz

async function calistir() {
  fs.mkdirSync(CIKIS, { recursive: true });
  const baslangic = Date.now();
  const eskiIndex = dosyaOku(path.join(CIKIS, 'index.json')) ?? {};
  const karoZamani = { ...(eskiIndex.karoZamani ?? {}) }; // karo -> son başarılı güncelleme (ISO)
  const basarili = [];
  const basarisiz = [];
  const atlanan = [];

  // En uzun süredir güncellenmeyen karo önce: yarım kalan çalışma bir sonrakinde tamamlanır.
  const isler = [];
  for (let s = ENLEM[0]; s <= ENLEM[1]; s++) for (let w = BOYLAM[0]; w <= BOYLAM[1]; w++) if (!karoAtla(s, w)) isler.push([s, w]);
  isler.sort((x, y) => (karoZamani[`${x[0]}_${x[1]}`] ?? '').localeCompare(karoZamani[`${y[0]}_${y[1]}`] ?? ''));

  async function karoIsle([s, w]) {
    const anahtar = `${s}_${w}`;
    if (Date.now() - baslangic > TOPLAM_SURE_MS) { atlanan.push(anahtar); return; }
    try {
      const satirlar = [];
      for (const el of await karoSorgula(s, w)) {
        const lat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
        const lon = typeof el.lon === 'number' ? el.lon : el.center?.lon;
        if (typeof lat !== 'number' || typeof lon !== 'number') continue;
        // bbox sorgusu kenardaki noktaları iki karoda döndürebilir; her nokta yalnız kendi karosuna yazılır.
        if (Math.floor(lat) !== s || Math.floor(lon) !== w) continue;
        const t = el.tags ?? {};
        satirlar.push([`${el.type[0]}${el.id}`, yuvarla(lat), yuvarla(lon), t.name ?? null, t.brand ?? t.operator ?? null]);
      }
      satirlar.sort((a, b) => a[0].localeCompare(b[0]));

      const dosya = path.join(CIKIS, `${anahtar}.json`);
      const eski = dosyaOku(dosya);
      if (eski && eski.length >= 10 && satirlar.length < eski.length * SUPHELI_DUSUS_ORANI) {
        throw new Error(`şüpheli düşüş ${eski.length} -> ${satirlar.length}`);
      }
      // Her karo hemen yazılır: sonraki karolar başarısız olsa bile bu ilerleme korunur.
      if (satirlar.length) fs.writeFileSync(dosya, JSON.stringify(satirlar));
      else if (fs.existsSync(dosya)) fs.rmSync(dosya);
      karoZamani[anahtar] = new Date().toISOString();
      basarili.push(anahtar);
      if (satirlar.length) console.log(`${anahtar}: ${satirlar.length}`);
    } catch (e) {
      console.warn(`Karo alınamadı (${e.message}); eski karo korunacak.`);
      basarisiz.push(anahtar);
    }
    await bekle(KARO_ARASI_MS);
  }

  const sira = [...isler];
  await Promise.all(Array.from({ length: PARALEL }, async () => {
    while (sira.length) await karoIsle(sira.shift());
  }));

  // Dizin, diskteki gerçek karo dosyalarından üretilir.
  const sayilar = {};
  let toplam = 0;
  for (const f of fs.readdirSync(CIKIS).sort()) {
    if (!/^\d+_\d+\.json$/.test(f)) continue;
    const n = dosyaOku(path.join(CIKIS, f))?.length ?? 0;
    sayilar[f.replace('.json', '')] = n;
    toplam += n;
  }
  fs.writeFileSync(path.join(CIKIS, 'index.json'), JSON.stringify({
    kaynak: 'OpenStreetMap contributors (ODbL 1.0)',
    kontrolTarihi: new Date().toISOString().slice(0, 10),
    toplam,
    basarisizKaro: basarisiz,
    atlananKaro: atlanan,
    karoZamani,
    karolar: sayilar,
  }));
  console.log(`${basarili.length}/${isler.length} karo güncellendi, ${basarisiz.length} başarısız, ${atlanan.length} süre nedeniyle ertelendi; diskte toplam ${toplam} istasyon.`);

  // Hiç ilerleme yoksa iş başarısız sayılsın (Overpass tamamen ulaşılamaz); kısmi ilerleme başarıdır.
  if (basarili.length === 0) throw new Error('Hiçbir karo alınamadı.');
}

calistir().catch((e) => { console.error('Hata:', e.message); process.exit(1); });
