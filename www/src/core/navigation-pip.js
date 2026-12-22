/**
 * navigation-pip.js
 * ---------------------------------------------------------------------------
 * Navigasyonun uygulama dışında sürmesi için NavigationPipPlugin.kt köprüsü: diğer uygulamaların
 * üstünde küçük pencere (Picture-in-Picture) ve arka planda konum almayı sürdüren bildirimli servis.
 * Eklenti yoksa (tarayıcı) sessizce hiçbir şey yapmaz.
 * ---------------------------------------------------------------------------
 */

import { registerPlugin, Capacitor } from '@capacitor/core';
import { logInfo, logWarn } from './logger.js';

const Plugin = registerPlugin('NavigationPip');
const TEXT_INTERVAL_MS = 15000;

let active = false;
let lastText = '';
let lastTextAt = 0;

const available = () => Capacitor.isPluginAvailable('NavigationPip');

/** Navigasyon şu an sürüyor mu? */
export const isNavigationActive = () => active;

/** @param {boolean} value */
export async function setNavigationActive(value) {
  if (active === value) return;
  active = value;
  lastText = '';
  if (!available()) return;
  try {
    const { pipSupported } = await Plugin.setActive({ active: value });
    logInfo('navigation-pip', `Navigasyon ${value ? 'başladı' : 'bitti'}; küçük pencere ${pipSupported ? 'destekleniyor' : 'desteklenmiyor'}`);
  } catch (error) {
    logWarn('navigation-pip', 'Arka plan navigasyonu ayarlanamadı', error);
  }
}

/** Bildirimdeki metin (ör. "12,4 km kaldı · varış 10:45"); en sık 15 sn'de bir yenilenir. */
export function setNavigationText(text) {
  const now = Date.now();
  if (!active || !available() || text === lastText || now - lastTextAt < TEXT_INTERVAL_MS) return;
  lastText = text;
  lastTextAt = now;
  Plugin.updateText({ text }).catch(() => {});
}

/** Küçük pencereye geçer. @returns {Promise<boolean>} geçilebildi mi */
export async function enterPip() {
  if (!available()) return false;
  try {
    return (await Plugin.enter()).entered === true;
  } catch {
    return false;
  }
}

/**
 * @param {{onPipChange: (inPip: boolean) => void, onEndRequested: () => void}} handlers
 */
export function initNavigationPip({ onPipChange, onEndRequested }) {
  if (!available()) return;
  Plugin.addListener('pipChange', ({ inPip }) => onPipChange(inPip));
  Plugin.addListener('endNavigation', onEndRequested);
}
