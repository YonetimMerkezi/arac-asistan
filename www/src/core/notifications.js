/**
 * notifications.js
 * Telefon bildirimleri: bakım/muayene/sigorta hatırlatmaları (uygulama kapalıyken de gelir) ve anlık bildirim.
 */

import { LocalNotifications } from '@capacitor/local-notifications';
import { getDueDate, getMaintenanceStatus } from '../maintenance/maintenance-status.js';
import { logInfo, logWarn } from './logger.js';

const CHANNEL_ID = 'sda_reminders';
const BASE_ID = 100000;
/** Süre dolmadan kaç gün önce haber verilir (0: son gün). */
const DAYS_BEFORE = [15, 3, 0];
const HOUR = 9;
/** Km sınırına bu kadar kala haber verilir. */
const KM_BEFORE = 500;
const KM_NOTIFIED_KEY = 'sda.maintenance.km-notified';

export async function hasNotificationPermission() {
  try {
    return (await LocalNotifications.checkPermissions()).display === 'granted';
  } catch {
    return false;
  }
}

export async function requestNotificationPermission() {
  try {
    return (await LocalNotifications.requestPermissions()).display === 'granted';
  } catch (error) {
    logWarn('notifications', 'Bildirim izni istenemedi', error);
    return false;
  }
}

let channelReady = null;
const ensureChannel = () => (channelReady ??= LocalNotifications.createChannel({
  id: CHANNEL_ID, name: 'Hatırlatmalar', description: 'Bakım, muayene, sigorta ve arıza uyarıları', importance: 4,
}).catch(() => {}));

const build = (id, title, body, at = null) => ({
  id, title, body, channelId: CHANNEL_ID, smallIcon: 'ic_stat_notify',
  ...(at ? { schedule: { at, allowWhileIdle: true } } : {}),
});

/** @param {number} id @param {string} title @param {string} body */
export async function notifyNow(id, title, body) {
  if (!await hasNotificationPermission()) return false;
  await ensureChannel();
  await LocalNotifications.schedule({ notifications: [build(id, title, body)] });
  return true;
}

const readNotified = () => { try { return new Set(JSON.parse(localStorage.getItem(KM_NOTIFIED_KEY) || '[]')); } catch { return new Set(); } };

/**
 * Bütün bakım kalemlerinin bildirimlerini baştan kurar. Kalem eklenince, silinince, yapılınca, uygulama açılınca
 * ve yolculuk bitince çağrılır.
 */
export async function syncMaintenanceNotifications(items, odometerKm, now = Date.now()) {
  try {
    const pending = (await LocalNotifications.getPending()).notifications.filter((n) => n.id >= BASE_ID);
    if (pending.length) await LocalNotifications.cancel({ notifications: pending.map(({ id }) => ({ id })) });
    if (!await hasNotificationPermission()) return;
    await ensureChannel();

    const notifications = [];
    const notified = readNotified();
    const stillNear = new Set();
    for (const item of items) {
      const due = getDueDate(item);
      if (due) {
        const dateText = due.toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric' });
        DAYS_BEFORE.forEach((days, i) => {
          const at = new Date(due.getFullYear(), due.getMonth(), due.getDate() - days, HOUR);
          if (at.getTime() <= now) return;
          notifications.push(build(BASE_ID + item.id * 10 + i, item.label,
            days ? `${days} gün kaldı (son gün ${dateText}).` : `Bugün son gün (${dateText}).`, at));
        });
      }
      const { kmRemaining } = getMaintenanceStatus(item, odometerKm, now);
      if (kmRemaining !== null && kmRemaining <= KM_BEFORE) {
        stillNear.add(item.id);
        if (!notified.has(item.id)) {
          notifications.push(build(BASE_ID + item.id * 10 + 9, item.label,
            kmRemaining > 0 ? `Yaklaşık ${Math.round(kmRemaining)} km kaldı.` : 'Kilometresi doldu.'));
        }
      }
    }
    if (notifications.length) await LocalNotifications.schedule({ notifications });
    localStorage.setItem(KM_NOTIFIED_KEY, JSON.stringify([...stillNear]));
    logInfo('notifications', `${notifications.length} hatırlatma kuruldu`);
  } catch (error) {
    logWarn('notifications', 'Hatırlatmalar kurulamadı', error);
  }
}
