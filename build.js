/**
 * build.js
 * ---------------------------------------------------------------------------
 * Derleme betiği (esbuild).
 *
 * Neden gerekli: `www/src` altındaki modüller `@capacitor/preferences` gibi
 * npm paketlerini "çıplak" (bare) import ile kullanıyor. Android WebView'daki
 * saf tarayıcı ES Module yükleyicisi bu isimleri çözemez (node_modules
 * kavramını bilmez). esbuild, tüm bağımlılık ağacını tek bir dosyada
 * paketleyerek offline çalışabilir hale getirir - projenin "internet yoksa
 * OBD özellikleri çalışmaya devam edecek" gereksinimiyle uyumlu.
 *
 * ÖNEMLİ: Kaynak dosya yapısı (her özellik ayrı dosyada) DEĞİŞMEDİ.
 * Bu betik sadece www/src/core/app-init.js'i giriş noktası kabul edip
 * www/dist/app.bundle.js'e paketler. index.html tek bir <script> ile bu
 * paketi yükler.
 *
 * Kullanım:
 *   node build.js          → tek seferlik derleme
 *   node build.js --watch  → değişiklikte otomatik yeniden derleme
 * ---------------------------------------------------------------------------
 */

import * as esbuild from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isWatch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const buildOptions = {
  entryPoints: { 'app.bundle': path.join(__dirname, 'www/src/core/app-init.js') },
  outdir: path.join(__dirname, 'www/dist'),
  // import() ile çağrılan bölümler (harita, bulut, rapor, grafik) ayrı dosyalara çıkar, gerekince yüklenir.
  splitting: true,
  chunkNames: 'parca-[hash]',
  bundle: true,
  format: 'esm',
  target: ['es2022', 'chrome100'],
  sourcemap: isWatch, // yayında kaynak haritası APK'ya girmesin (~15 MB)
  loader: { '.ttf': 'base64' }, // PDF raporlarının Türkçe yazı tipi (core/pdf-font.js)
  minify: !isWatch,
  logLevel: 'info',
  // CI, APP_BUILD ortam değişkeniyle GitHub çalıştırma numarasını verir; uygulama içi güncelleme
  // bu numarayı yayınlanan en son sürümle karşılaştırır (yerel derlemede 0).
  define: { __APP_BUILD__: JSON.stringify(process.env.APP_BUILD || '0') },
};

/** ui/icons.js'e ya da stil dosyalarına (content) eklenip yazı tipine konmamış simge ekranda yazı olarak görünür: derlemede yakalanır. */
function checkIcons() {
  const map = fs.readFileSync(path.join(__dirname, 'www/src/ui/icons.js'), 'utf8').split('const ICON_MAP')[1].split('};')[0];
  const used = [...map.matchAll(/:\s*'([a-z0-9_]+)'/g)].map((m) => m[1]);
  const styles = path.join(__dirname, 'www/src/ui/styles');
  for (const file of fs.readdirSync(styles)) {
    used.push(...[...fs.readFileSync(path.join(styles, file), 'utf8').matchAll(/content:\s*['"]([a-z0-9_]+)['"]/g)].map((m) => m[1]));
  }
  const inFont = new Set(fs.readFileSync(path.join(__dirname, 'www/assets/fonts/simgeler.txt'), 'utf8').split(/\s+/));
  const missing = used.filter((name) => !inFont.has(name));
  if (missing.length) throw new Error(`Simge yazı tipinde eksik: ${missing.join(', ')} (scripts/simge-yazitipi.py çalıştırın)`);
}

/**
 * Derlemeyi çalıştırır. Watch modunda esbuild context API'si kullanılır.
 */
async function run() {
  // MapLibre'nin stil dosyası: index.html bunu ./dist/maplibre-gl.css olarak yükler.
  fs.rmSync(path.join(__dirname, 'www/dist'), { recursive: true, force: true }); // eski parçalar APK'ya girmesin
  fs.mkdirSync(path.join(__dirname, 'www/dist'), { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, 'node_modules/maplibre-gl/dist/maplibre-gl.css'),
    path.join(__dirname, 'www/dist/maplibre-gl.css'),
  );
  // Leaflet (Harita sekmesi) stili de yerelden: internetsiz açılışta harita bozulmasın.
  fs.copyFileSync(
    path.join(__dirname, 'node_modules/leaflet/dist/leaflet.css'),
    path.join(__dirname, 'www/dist/leaflet.css'),
  );
  fs.cpSync(path.join(__dirname, 'node_modules/leaflet/dist/images'), path.join(__dirname, 'www/dist/images'), { recursive: true });
  checkIcons();
  if (isWatch) {
    const ctx = await esbuild.context(buildOptions);
    await ctx.watch();
    console.log('[build] Değişiklikler izleniyor (watch modu)...');
  } else {
    await esbuild.build(buildOptions);
    console.log('[build] Derleme tamamlandı: www/dist/app.bundle.js');
  }
}

run().catch((error) => {
  console.error('[build] Derleme hatası:', error);
  process.exit(1);
});
