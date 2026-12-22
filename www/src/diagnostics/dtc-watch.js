/**
 * dtc-watch.js
 * Araca bağlanınca (sürüş başına bir kez) arıza kodlarını sessizce okur; öncekilerden farklı bir kod varsa haber
 * verir. "Bekleyen" kodlar, arıza lambası henüz yanmadan motor beyninin kaydettiği şüpheli arızalardır.
 */

import { Preferences } from '@capacitor/preferences';
import { readDtcCodes, readPendingDtcCodes } from '../obd/elm327.js';
import { recordDtcReading } from '../data/dtc-repository.js';
import { getDtcDescription } from './dtc-descriptions.js';
import { notifyNow } from '../core/notifications.js';
import { speak } from '../voice/tts.js';
import { logInfo } from '../core/logger.js';

const KNOWN_KEY = 'sda_known_dtcs';
const NOTIFICATION_ID = 90001;

export async function checkForNewDtcs() {
  const stored = await readDtcCodes();
  if (stored === null) return; // araç yanıt vermedi: "arıza yok" sayılmaz
  const pending = (await readPendingDtcCodes()) ?? [];

  const { value } = await Preferences.get({ key: KNOWN_KEY });
  const known = new Set(value ? JSON.parse(value) : []);
  // Bekleyen kod kalıcıya dönerse yeniden haber verilir (artık lamba yanmıştır).
  const current = [...stored, ...pending.filter((c) => !stored.includes(c)).map((c) => `${c}?`)];
  await Preferences.set({ key: KNOWN_KEY, value: JSON.stringify(current) });

  const fresh = current.filter((c) => !known.has(c));
  if (fresh.length === 0) return;
  if (stored.some((c) => fresh.includes(c))) await recordDtcReading(stored);

  const lasting = fresh.filter((c) => !c.endsWith('?'));
  const list = (lasting.length ? lasting : fresh).map((c) => c.replace('?', ''));
  const title = lasting.length ? 'Yeni arıza kodu' : 'Lamba yanmadan şüpheli arıza';
  const names = list.map((c) => getDtcDescription(c).title);
  logInfo('dtc-watch', `${title}: ${fresh.join(', ')}`);
  void notifyNow(NOTIFICATION_ID, title, list.map((c, i) => `${c}: ${names[i]}`).join('\n'));
  void speak(`${lasting.length ? 'Araçta yeni arıza kodu var' : 'Arıza lambası yanmadı ama motor beyni şüpheli bir arıza kaydetti'}: ${names.slice(0, 2).join(', ')}. Ayrıntı arıza ekranında.`);
}
