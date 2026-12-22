/**
 * maintenance-reminder.js
 * ---------------------------------------------------------------------------
 * Bakım kalemlerini tahmini kilometre sayacı ve güncel tarihe göre kontrol
 * eder; süresi/kilometresi dolan bir kalem için BİR KEZ sesli hatırlatma yapar
 * (aynı kalem için tekrar tekrar uyarmaz - Preferences'ta "uyarıldı" işareti tutulur).
 * ---------------------------------------------------------------------------
 */

import { Preferences } from '@capacitor/preferences';
import { listMaintenanceItems } from '../data/maintenance-repository.js';
import { getEstimatedOdometerKm } from '../fuel/odometer-estimator.js';
import { syncMaintenanceNotifications } from '../core/notifications.js';
import { getMaintenanceStatus } from './maintenance-status.js';
import { speak } from '../voice/tts.js';
import { logInfo } from '../core/logger.js';

/** @type {string} Daha önce uyarılmış kalem id'lerini tutan Preferences anahtarı. */
const ALERTED_KEY = 'sda_maintenance_alerted_ids';

/**
 * Tüm bakım kalemlerini kontrol eder; süresi dolmuş ve daha önce
 * uyarılmamış kalemler için sesli hatırlatma yapar.
 * @returns {Promise<void>}
 */
export async function checkMaintenanceDue() {
  const [items, odometerKm] = await Promise.all([
    listMaintenanceItems(),
    getEstimatedOdometerKm(),
  ]);
  if (items.length === 0) return;

  const alertedIds = await getAlertedIds();
  const now = Date.now();
  const newlyDue = items.filter((item) => !alertedIds.has(item.id) && getMaintenanceStatus(item, odometerKm, now).due);

  for (const item of newlyDue) {
    alertedIds.add(item.id);
    void speak(`${item.label} bakım zamanı geldi.`);
    logInfo('maintenance-reminder', `Bakım hatırlatması: ${item.label}`);
  }

  if (newlyDue.length > 0) {
    await saveAlertedIds(alertedIds);
  }
}

/**
 * En yakın (henüz süresi dolmamış) bakım kalemini döndürür - sesli komut
 * "bakım ne zaman" bunu kullanır.
 * @returns {Promise<{item: import('../data/maintenance-repository.js').MaintenanceItem, kmRemaining: number|null}|null>}
 */
export async function getNextUpcomingMaintenance() {
  const [items, odometerKm] = await Promise.all([listMaintenanceItems(), getEstimatedOdometerKm()]);
  if (items.length === 0) return null;

  // Km ya da süre sınırına en çok yaklaşmış kalem (süre, günde ~40 km sayılarak km ile karşılaştırılır).
  const distance = ({ kmRemaining, daysRemaining }) => Math.min(kmRemaining ?? Infinity, (daysRemaining ?? Infinity) * 40);
  const withRemaining = items
    .map((item) => ({ item, ...getMaintenanceStatus(item, odometerKm) }))
    .filter((x) => x.kmRemaining !== null || x.daysRemaining !== null)
    .sort((a, b) => distance(a) - distance(b));

  return withRemaining[0] ?? null;
}

/** Telefon bildirimlerini güncel kalemlere ve kilometreye göre yeniden kurar. */
export async function syncReminders() {
  const [items, odometerKm] = await Promise.all([listMaintenanceItems(), getEstimatedOdometerKm()]);
  await syncMaintenanceNotifications(items, odometerKm);
}

/** Bakım yapıldı/silindi: bir sonraki süresi dolduğunda yeniden hatırlatılsın. */
export async function clearMaintenanceAlert(id) {
  const ids = await getAlertedIds();
  if (ids.delete(id)) await saveAlertedIds(ids);
}

/**
 * @returns {Promise<Set<number>>}
 */
async function getAlertedIds() {
  const { value } = await Preferences.get({ key: ALERTED_KEY });
  return new Set(value ? JSON.parse(value) : []);
}

/**
 * @param {Set<number>} ids
 * @returns {Promise<void>}
 */
async function saveAlertedIds(ids) {
  await Preferences.set({ key: ALERTED_KEY, value: JSON.stringify([...ids]) });
}
