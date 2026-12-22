/**
 * greeting.js
 * ---------------------------------------------------------------------------
 * Araç (ECU) bağlantısının doğrulanması ve ardından okunan karşılama cümlesi.
 *
 * KURAL: Sesli asistan, ECU gerçekten veri vermeden HİÇBİR ŞEY söylemez. Önce
 * readGreetingValues() dört PID okur; en az biri gerçekten okunmadıysa bağlantı
 * doğrulanmış sayılmaz ve sessiz kalınır (eskiden "araca bağlanılıyor ama henüz
 * veri alınamıyor" deniyordu - kontak kapalıyken bile konuşuyordu). Doğrulama,
 * Ayarlar'daki sesli okuma tercihinden BAĞIMSIZDIR; yalnızca "SÖYLENSİN Mİ" ve
 * "NELER söylensin" tercihe bağlıdır (bkz. core/greeting-preferences-store.js).
 *
 * Doğrulama ile konuşma ayrıdır: çağıran (app-init.js) önce ECU'yu "bağlandı"
 * yapar, göstergeler hemen akmaya başlar; karşılama sonra, beklenmeden okunur.
 * (Eskiden konuşma bitene kadar göstergeler donuk kalıyordu.)
 * ---------------------------------------------------------------------------
 */

import { queryPid } from '../obd/elm327.js';
import { speak } from './tts.js';
import { isGreetingSpoken, getGreetingFields } from '../core/greeting-preferences-store.js';
import { logInfo, logWarn } from '../core/logger.js';

/**
 * @typedef {Object} GreetingValues
 * @property {{value:number}|null} coolant
 * @property {{value:number}|null} outside
 * @property {{value:number}|null} voltage
 * @property {{value:number}|null} fuel
 */

/**
 * ECU'dan karşılama değerlerini okur. Hiçbiri okunamazsa null döner: ECU bağlantısı DOĞRULANMADI.
 * @returns {Promise<GreetingValues|null>}
 */
export async function readGreetingValues() {
  const readings = await Promise.allSettled([
    queryPid('05'), // motor sıcaklığı
    queryPid('46'), // dış sıcaklık
    queryPid('42'), // akü voltajı
    queryPid('2F'), // yakıt seviyesi
  ]);
  const [coolant, outside, voltage, fuel] = readings.map((r) => (r.status === 'fulfilled' ? r.value : null));
  if (coolant === null && outside === null && voltage === null && fuel === null) {
    logWarn('greeting', 'Hiçbir PID okuması başarılı olmadı - ECU bağlantısı doğrulanamadı, sesli asistan sessiz kalıyor');
    return null;
  }
  return { coolant, outside, voltage, fuel };
}

/**
 * Doğrulanmış ECU değerleriyle karşılama cümlesini (tercih açıksa) seslendirir.
 * YALNIZCA readGreetingValues() null olmayan bir sonuç verdikten sonra çağrılmalıdır.
 * @param {string} ownerName
 * @param {GreetingValues} values
 * @returns {Promise<void>}
 */
export async function speakConnectionGreeting(ownerName, values) {
  if (!values) return;
  const { coolant, outside, voltage, fuel } = values;
  const fields = new Set(getGreetingFields());
  const parts = [ownerName ? `Merhaba ${ownerName}.` : 'Merhaba.'];

  if (fields.has('success')) parts.push('Araç bağlantısı başarılı.');
  if (fields.has('coolant') && coolant) parts.push(`Motor sıcaklığı ${Math.round(coolant.value)} derece.`);
  if (fields.has('outside') && outside) parts.push(`Dış hava sıcaklığı ${Math.round(outside.value)} derece.`);
  if (fields.has('voltage') && voltage) parts.push(`Akü voltajı ${voltage.value.toFixed(1).replace('.', ',')} volt.`);
  if (fields.has('fuel') && fuel) parts.push(`Yakıt seviyeniz yüzde ${Math.round(fuel.value)}.`);
  if (fields.has('closing')) {
    parts.push('Sürüş kaydı başlatılıyor.');
    parts.push('İyi yolculuklar.');
  }

  const sentence = parts.join(' ');
  logInfo('greeting', `Karşılama cümlesi: "${sentence}"`);

  if (!isGreetingSpoken()) {
    logInfo('greeting', 'Karşılama sesi kapalı (Ayarlar) - yalnızca günlüğe yazıldı, seslendirilmedi.');
    return;
  }
  try {
    await speak(sentence);
  } catch (error) {
    logWarn('greeting', 'Karşılama cümlesi seslendirilemedi', error);
  }
}
