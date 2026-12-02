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
const SORGU = '[out:json][timeout:180];area["ISO3166-1"="TR"][admin_level=2]->.a;nwr[amenity=fuel](area.a);out center tags;';
const EN_AZ_BEKLENEN = 8000; // OSM'de ~12.000 var; bunun altı = eksik/bozuk yanıt.

async function overpass() {
  let son;
  for (const ayna of AYNALAR) {
    for (let deneme = 0; deneme < 2; deneme++) {
      const dc = new AbortController();
      const zt = setTimeout(() => dc.abort(), 200000);
      try {
        const r = await fetch(ayna, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
          body: `data=${encodeURIComponent(SORGU)}`,
          signal: dc.signal,
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const veri = await r.json();
        if ((veri.elements?.length ?? 0) >= EN_AZ_BEKLENEN) return veri.elements;
        throw new Error(`Yetersiz sonuç: ${veri.elements?.length ?? 0}`);
      } catch (e) {
        son = e;
        console.warn(`${ayna} deneme ${deneme + 1} başarısız: ${e.message}`);
        await new Promise((r) => setTimeout(r, 5000));
      } finally {
        clearTimeout(zt);
      }
    }
  }
  throw new Error(`Tüm Overpass aynaları başarısız: ${son?.message}`);
}

const yuvarla = (x) => Math.round(x * 1e5) / 1e5;

async function calistir() {
  const elemanlar = await overpass();
  const karolar = new Map();
  let toplam = 0;
  for (const el of elemanlar) {
    const lat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
    const lon = typeof el.lon === 'number' ? el.lon : el.center?.lon;
    if (typeof lat !== 'number' || typeof lon !== 'number') continue;
    const t = el.tags ?? {};
    const satir = [`${el.type[0]}${el.id}`, yuvarla(lat), yuvarla(lon), t.name ?? null, t.brand ?? t.operator ?? null];
    const anahtar = `${Math.floor(lat)}_${Math.floor(lon)}`;
    if (!karolar.has(anahtar)) karolar.set(anahtar, []);
    karolar.get(anahtar).push(satir);
    toplam++;
  }

  fs.rmSync(CIKIS, { recursive: true, force: true });
  fs.mkdirSync(CIKIS, { recursive: true });
  const sayilar = {};
  for (const [anahtar, satirlar] of karolar) {
    satirlar.sort((a, b) => a[0].localeCompare(b[0]));
    fs.writeFileSync(path.join(CIKIS, `${anahtar}.json`), JSON.stringify(satirlar));
    sayilar[anahtar] = satirlar.length;
  }
  fs.writeFileSync(path.join(CIKIS, 'index.json'), JSON.stringify({
    kaynak: 'OpenStreetMap contributors (ODbL 1.0)',
    kontrolTarihi: new Date().toISOString().slice(0, 10),
    toplam,
    karolar: sayilar,
  }));
  console.log(`${toplam} istasyon, ${karolar.size} karo yazıldı.`);
}

calistir().catch((e) => { console.error('Hata:', e.message); process.exit(1); });
