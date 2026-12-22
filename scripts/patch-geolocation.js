/**
 * patch-geolocation.js
 * ---------------------------------------------------------------------------
 * @capacitor/geolocation 6.x Android'de watchPosition için konum isteğini
 * SABİT 10 SANİYE aralıkla kuruyor (`new LocationRequest.Builder(10000)`);
 * JS'ten verilen `timeout` yalnızca toplu teslim gecikmesi, `minimumUpdateInterval`
 * ise yalnızca alt sınır oluyor. Sonuç: telefonda başka bir uygulama (ör. Google
 * Haritalar) konum istemiyorsa uygulama konumu ~10 sn'de bir alıyordu. 110 km/s'te
 * bu, iki konum arasında 300 m demek: araç haritada zıplıyor, dönüşler kaçıyor,
 * gereksiz "rotadan çıktınız" ve yanlış yeniden rota oluşuyordu ("GPS stabil değil").
 *
 * Bu betik (npm install sonrasında otomatik çalışır) aralığı JS'ten verilen
 * `timeout` değerine bağlar (gps-tracker.js: 1000 ms).
 *
 * İkinci yama: eklenti, uygulama ön plandan çıkınca (küçük pencereye geçince bile) konumu kapatıyordu.
 * Navigasyon (NavigationPipPlugin.kt "sda.navActive") ya da yolculuk kaydı (BackgroundServicePlugin.kt "sda.tripActive")
 * sürerken kapatmaz. Betik hiçbir zaman derlemeyi
 * kırmaz: kalıp bulunamazsa (paket sürümü değişti) yalnızca uyarı yazar.
 * ---------------------------------------------------------------------------
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const DIR = 'node_modules/@capacitor/geolocation/android/src/main/java/com/capacitorjs/plugins/geolocation/';
const PATCHES = [
  {
    file: `${DIR}Geolocation.java`,
    marker: 'smart-drive-ai: patch-geolocation',
    from: 'new LocationRequest.Builder(10000)',
    to: 'new LocationRequest.Builder(Math.max(500, timeout)) /* smart-drive-ai: patch-geolocation */',
    done: 'Konum güncelleme aralığı JS "timeout" değerine bağlandı (10 sn -> 1 sn).',
  },
  {
    file: `${DIR}GeolocationPlugin.java`,
    marker: 'smart-drive-ai: navigasyon ve yolculuk',
    from: '        implementation.clearLocationUpdates();\n    }\n\n    @Override\n    protected void handleOnResume()',
    to: '        if (!"1".equals(System.getProperty("sda.navActive")) && !"1".equals(System.getProperty("sda.tripActive"))) /* smart-drive-ai: navigasyon ve yolculuk */ implementation.clearLocationUpdates();\n    }\n\n    @Override\n    protected void handleOnResume()',
    done: 'Navigasyon ve yolculuk kaydı sürerken arka planda konum açık kalacak.',
  },
];

for (const { file, marker, from, to, done } of PATCHES) {
  try {
    if (!existsSync(file)) { console.warn(`[patch-geolocation] ${file} bulunamadı; atlandı.`); continue; }
    const source = readFileSync(file, 'utf8');
    if (source.includes(marker)) console.log('[patch-geolocation] Zaten uygulanmış.');
    else if (!source.includes(from)) console.warn(`[patch-geolocation] UYARI: beklenen kalıp yok (paket sürümü değişmiş olabilir): ${done}`);
    else { writeFileSync(file, source.replace(from, to)); console.log(`[patch-geolocation] ${done}`); }
  } catch (error) {
    console.warn('[patch-geolocation] Uygulanamadı (derleme sürüyor):', error?.message ?? error);
  }
}
