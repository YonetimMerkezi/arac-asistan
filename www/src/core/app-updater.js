/**
 * app-updater.js
 * ---------------------------------------------------------------------------
 * Uygulama içi güncelleme. GitHub Actions her derlemede "b<numara>" etiketli
 * bir sürüm yayınlar (APK ekli). Bu modül en son sürümü GitHub'dan sorar,
 * kendi derleme numarasıyla karşılaştırır ve yeni sürüm varsa APK'yı
 * AppUpdatePlugin (native) üzerinden indirip kurulum ekranını açar.
 *
 * Güvenlik: yalnızca bu deponun sürüm adresi kabul edilir; Android ayrıca
 * yeni APK'nın mevcut uygulamayla aynı imzada olmasını şart koşar.
 * ---------------------------------------------------------------------------
 */

import { registerPlugin } from '@capacitor/core';
import { Browser } from '@capacitor/browser';
import { logInfo, logWarn } from './logger.js';

const AppUpdate = registerPlugin('AppUpdate');

const RELEASES_URL = 'https://api.github.com/repos/YonetimMerkezi/arac-asistan/releases/latest';
const DOWNLOAD_PREFIX = 'https://github.com/YonetimMerkezi/arac-asistan/releases/download/';
const AUTO_CHECK_INTERVAL_MS = 15 * 60 * 1000;
const CHECK_TIMEOUT_MS = 10000;

/** Bu APK'nın derleme numarası (CI: GitHub çalıştırma numarası; yerel derlemede 0). */
// eslint-disable-next-line no-undef
export const APP_BUILD = Number(typeof __APP_BUILD__ !== 'undefined' ? __APP_BUILD__ : 0) || 0;

/**
 * @typedef {Object} UpdateInfo
 * @property {boolean} available - Yüklüden daha yeni bir sürüm var mı.
 * @property {number} build - Yayınlanan en son sürümün numarası.
 * @property {string|null} url - APK indirme adresi.
 * @property {string} notes - Sürüm notu (son commit mesajı).
 * @property {string|null} publishedAt
 * @property {number} currentBuild
 */

/**
 * GitHub'daki en son sürümü sorgular.
 * @returns {Promise<UpdateInfo>}
 * @throws ağ/format hatasında
 */
export async function checkForUpdate() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  let release;
  try {
    const response = await fetch(RELEASES_URL, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller.signal,
    });
    if (response.status === 404) {
      return { available: false, build: 0, url: null, notes: '', publishedAt: null, currentBuild: APP_BUILD };
    }
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
    release = await response.json();
  } finally {
    clearTimeout(timer);
  }

  const match = /^b(\d+)$/.exec(release.tag_name ?? '');
  const asset = (release.assets ?? []).find((a) => /\.apk$/i.test(a.name ?? ''));
  const url = asset?.browser_download_url ?? null;
  const build = match ? Number(match[1]) : 0;
  const safeUrl = url && url.startsWith(DOWNLOAD_PREFIX) ? url : null;

  latest = {
    available: Boolean(safeUrl) && build > APP_BUILD,
    build,
    url: safeUrl,
    notes: (release.body ?? '').trim(),
    publishedAt: release.published_at ?? null,
    currentBuild: APP_BUILD,
  };
  listeners.forEach((listener) => listener(latest));
  return latest;
}

/** @type {UpdateInfo|null} Son denetimin sonucu. */
let latest = null;
/** @type {Set<(info: UpdateInfo) => void>} */
const listeners = new Set();

/** Her denetim sonucunda (elle ya da otomatik) çağrılır; bilinen sonuç varsa hemen de bildirilir. */
export function onUpdateInfo(callback) {
  listeners.add(callback);
  if (latest) callback(latest);
  return () => listeners.delete(callback);
}

let lastAutoCheckAt = 0;

/** Otomatik denetim: açılışta, uygulama her öne geldiğinde ve açık kaldıkça; en sık 15 dakikada bir. */
export function startAutoUpdateChecks() {
  const run = async () => {
    if (document.visibilityState !== 'visible' || !navigator.onLine) return;
    if (latest?.available || Date.now() - lastAutoCheckAt < AUTO_CHECK_INTERVAL_MS) return;
    lastAutoCheckAt = Date.now();
    try {
      await checkForUpdate();
    } catch (error) {
      lastAutoCheckAt = Date.now() - AUTO_CHECK_INTERVAL_MS + 60000; // bir dakika sonra yeniden denenebilir
      logWarn('app-updater', 'Otomatik güncelleme denetimi başarısız', error);
    }
  };
  setTimeout(run, 4000);
  setInterval(run, 60000);
  document.addEventListener('visibilitychange', run);
  window.addEventListener('online', run);
}

/**
 * APK'yı indirir ve kurulum ekranını açar.
 * @param {UpdateInfo} info
 * @param {(percent: number) => void} [onProgress]
 * @returns {Promise<{status: 'installer-opened'|'needs-permission'|'browser'}>}
 */
export async function downloadAndInstall(info, onProgress) {
  if (!info.url) throw new Error('İndirme adresi yok');

  let listener = null;
  try {
    const { allowed } = await AppUpdate.canInstall();
    if (!allowed) {
      await AppUpdate.openInstallSettings();
      return { status: 'needs-permission' };
    }
    listener = await AppUpdate.addListener('progress', (event) => onProgress?.(event.percent));
    await AppUpdate.downloadAndInstall({ url: info.url });
    logInfo('app-updater', `Kurulum ekranı açıldı (#${info.build})`);
    return { status: 'installer-opened' };
  } catch (error) {
    if (error?.code === 'NEEDS_PERMISSION') {
      await AppUpdate.openInstallSettings().catch(() => {});
      return { status: 'needs-permission' };
    }
    // Native eklenti yoksa (ör. eski APK / tarayıcı) sistem tarayıcısıyla indir.
    if (/not implemented|UNIMPLEMENTED/i.test(String(error?.message ?? error))) {
      await Browser.open({ url: info.url });
      return { status: 'browser' };
    }
    throw error;
  } finally {
    await listener?.remove();
  }
}
