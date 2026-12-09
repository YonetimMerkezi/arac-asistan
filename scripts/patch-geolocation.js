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
 * `timeout` değerine bağlar (gps-tracker.js: 1000 ms). Betik hiçbir zaman derlemeyi
 * kırmaz: kalıp bulunamazsa (paket sürümü değişti) yalnızca uyarı yazar.
 * ---------------------------------------------------------------------------
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const FILE = 'node_modules/@capacitor/geolocation/android/src/main/java/com/capacitorjs/plugins/geolocation/Geolocation.java';
const FROM = 'new LocationRequest.Builder(10000)';
const TO = 'new LocationRequest.Builder(Math.max(500, timeout)) /* smart-drive-ai: patch-geolocation */';

try {
  if (!existsSync(FILE)) {
    console.warn(`[patch-geolocation] ${FILE} bulunamadı; atlandı.`);
  } else {
    const source = readFileSync(FILE, 'utf8');
    if (source.includes('smart-drive-ai: patch-geolocation')) {
      console.log('[patch-geolocation] Zaten uygulanmış.');
    } else if (!source.includes(FROM)) {
      console.warn('[patch-geolocation] UYARI: beklenen kalıp yok (paket sürümü değişmiş olabilir); konum aralığı düzeltilemedi.');
    } else {
      writeFileSync(FILE, source.replace(FROM, TO));
      console.log('[patch-geolocation] Konum güncelleme aralığı JS "timeout" değerine bağlandı (10 sn -> 1 sn).');
    }
  }
} catch (error) {
  console.warn('[patch-geolocation] Uygulanamadı (derleme sürüyor):', error?.message ?? error);
}
