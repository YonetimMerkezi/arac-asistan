/**
 * patch-manifest.js
 * ---------------------------------------------------------------------------
 * `npx cap add android` her CI çalışmasında AndroidManifest.xml'i sıfırdan
 * üretir (proje repoda "android/" platformunu commit etmiyor - bkz.
 * .github/workflows/build-android.yml). Bu betik, üretilen manifest'e
 * gerekli izinleri VE SmartDriveForegroundService kaydını ekler.
 *
 * DÜZELTME (geçmiş hata): Önceki sürüm, bir iznin manifest'te zaten olup
 * olmadığını `line.trim().split(' android:')[0]` ile kontrol ediyordu - bu
 * HER satır için aynı jenerik "<uses-permission" dizesini üretiyordu, yani
 * script tüm izinleri tek grup sanıyordu. Artık her iznin GERÇEK adı ayrı
 * ayrı kontrol ediliyor.
 *
 * Node.js'in yerleşik `fs` modülü dışında bağımlılık kullanılmaz.
 * ---------------------------------------------------------------------------
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const MANIFEST_PATH = 'android/app/src/main/AndroidManifest.xml';

/** @type {string[]} Eklenecek izin satırları (zaten varsa tekrar eklenmez). */
const REQUIRED_PERMISSIONS = [
  '    <uses-permission android:name="android.permission.BLUETOOTH" android:maxSdkVersion="30" />',
  '    <uses-permission android:name="android.permission.BLUETOOTH_ADMIN" android:maxSdkVersion="30" />',
  '    <uses-permission android:name="android.permission.BLUETOOTH_CONNECT" />',
  '    <uses-permission android:name="android.permission.BLUETOOTH_SCAN" android:usesPermissionFlags="neverForLocation" />',
  '    <uses-permission android:name="android.permission.RECORD_AUDIO" />',
  '    <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />',
  '    <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />',
  '    <uses-permission android:name="android.permission.INTERNET" />',
  '    <uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />',
  '    <uses-permission android:name="android.permission.FOREGROUND_SERVICE" />',
  '    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE" />',
  '    <uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION" />',
  '    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />',
  '    <uses-permission android:name="android.permission.WAKE_LOCK" />',
  '    <uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED" />',
  '    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />',
];

/** @type {string} <application> içine (arka plan servisi) eklenecek servis kaydı. */
const SERVICE_DECLARATION = `        <provider
            android:name=".UpdateFileProvider"
            android:authorities="${'$'}{applicationId}.updatefileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/update_file_paths" />
        </provider>
        <service
            android:name=".SmartDriveForegroundService"
            android:enabled="true"
            android:exported="false"
            android:foregroundServiceType="connectedDevice|location" />
        <receiver
            android:name=".BootReceiver"
            android:enabled="true"
            android:exported="false">
            <intent-filter>
                <action android:name="android.intent.action.BOOT_COMPLETED" />
            </intent-filter>
        </receiver>
`;

/** @type {string[]} AppLauncherPlugin'in "yüklü mü" kontrolü/başlatma yapabilmesi için
 * görünür olması gereken paket adları (bkz. core/app-launcher.js - aynı liste). */
const QUERIES_PACKAGES = [
  'com.spotify.music',
  'com.google.android.apps.youtube.music',
  'com.turkcell.gncplay',
  'com.turktelekom.muud',
  'deezer.android.app',
  'com.apple.android.music',
];

/**
 * Bir izin satırından gerçek izin adını (android:name="...") çıkarır.
 * @param {string} line
 * @returns {string}
 */
function extractPermissionKey(line) {
  const match = line.match(/android:name="([^"]+)"/);
  return match ? `android:name="${match[1]}"` : line.trim();
}

function patchPermissions(manifest) {
  const missingLines = REQUIRED_PERMISSIONS.filter(
    (line) => !manifest.includes(extractPermissionKey(line)),
  );

  if (missingLines.length === 0) {
    console.log('[patch-manifest] Tüm izinler zaten mevcut.');
    return manifest;
  }

  const insertion = `${missingLines.join('\n')}\n`;
  const patched = manifest.replace(/(<manifest[^>]*>\n)/, `$1${insertion}`);

  if (patched === manifest) {
    throw new Error('[patch-manifest] <manifest> etiketi bulunamadı, izin eklenemedi.');
  }

  console.log(`[patch-manifest] ${missingLines.length} izin satırı eklendi: ${missingLines.map(extractPermissionKey).join(', ')}`);
  return patched;
}

function patchServiceDeclaration(manifest) {
  if (manifest.includes('SmartDriveForegroundService')) {
    console.log('[patch-manifest] Servis kaydı zaten mevcut.');
    return manifest;
  }

  const patched = manifest.replace(/(\s*<\/application>)/, `\n${SERVICE_DECLARATION}$1`);

  if (patched === manifest) {
    throw new Error('[patch-manifest] </application> etiketi bulunamadı, servis kaydedilemedi.');
  }

  console.log('[patch-manifest] SmartDriveForegroundService kaydedildi.');
  return patched;
}

/**
 * Android 11+ (API 30+) paket görünürlüğü için <queries> bloğunu ekler -
 * bu olmadan AppLauncherPlugin.kt başka hiçbir uygulamayı (müzik uygulamaları
 * dahil) "yüklü mü" diye göremez veya başlatamaz.
 * @param {string} manifest
 * @returns {string}
 */
function patchQueries(manifest) {
  if (manifest.includes('<queries>')) {
    console.log('[patch-manifest] <queries> bloğu zaten mevcut.');
    return manifest;
  }

  const packageLines = QUERIES_PACKAGES
    .map((pkg) => `        <package android:name="${pkg}" />`)
    .join('\n');
  const block = `    <queries>\n${packageLines}\n    </queries>\n`;

  const patched = manifest.replace(/(<manifest[^>]*>\n)/, `$1${block}`);

  if (patched === manifest) {
    throw new Error('[patch-manifest] <manifest> etiketi bulunamadı, <queries> eklenemedi.');
  }

  console.log(`[patch-manifest] <queries> bloğu eklendi (${QUERIES_PACKAGES.length} paket).`);
  return patched;
}

/**
 * Ekranın telefon yan dönünce otomatik dönmesi için ana etkinliği "fullSensor"
 * yapar (dikey, yatay ve ters yönler). Capacitor şablonu configChanges'ta
 * orientation'ı zaten yönettiği için dönüşte etkinlik yeniden başlamaz.
 * @param {string} manifest
 * @returns {string}
 */
function patchOrientation(manifest) {
  if (manifest.includes('android:screenOrientation')) {
    console.log('[patch-manifest] screenOrientation zaten tanımlı.');
    return manifest;
  }
  const patched = manifest.replace(/(<activity\b[^>]*android:name="[^"]*MainActivity")/, '$1\n            android:screenOrientation="fullSensor"');
  if (patched === manifest) {
    throw new Error('[patch-manifest] MainActivity bulunamadı, screenOrientation eklenemedi.');
  }
  console.log('[patch-manifest] screenOrientation=fullSensor eklendi.');
  return patched;
}

/**
 * Navigasyonun küçük pencerede (Picture-in-Picture) sürmesi için ana etkinliği işaretler. Pencere boyutu
 * değişince etkinliğin yeniden başlamaması (navigasyonun sıfırlanmaması) configChanges'a bağlıdır.
 * @param {string} manifest
 * @returns {string}
 */
function patchPictureInPicture(manifest) {
  if (manifest.includes('android:supportsPictureInPicture')) return manifest;
  const patched = manifest.replace(/(<activity\b[^>]*android:name="[^"]*MainActivity")/, '$1\n            android:supportsPictureInPicture="true"');
  if (patched === manifest) throw new Error('[patch-manifest] MainActivity bulunamadı, küçük pencere desteği eklenemedi.');
  const changes = patched.match(/android:configChanges="([^"]*)"/)?.[1].split('|') ?? [];
  const missing = ['screenSize', 'smallestScreenSize', 'screenLayout', 'orientation'].filter((c) => !changes.includes(c));
  if (missing.length) throw new Error(`[patch-manifest] configChanges eksik: ${missing.join(', ')}`);
  console.log('[patch-manifest] supportsPictureInPicture eklendi.');
  return patched;
}

function writeUpdatePaths() {
  mkdirSync('android/app/src/main/res/xml', { recursive: true });
  writeFileSync(
    'android/app/src/main/res/xml/update_file_paths.xml',
    '<?xml version="1.0" encoding="utf-8"?>\n<paths>\n    <cache-path name="updates" path="updates/" />\n</paths>\n',
    'utf8',
  );
}

function main() {
  writeUpdatePaths();
  let manifest = readFileSync(MANIFEST_PATH, 'utf8');
  manifest = patchPermissions(manifest);
  manifest = patchServiceDeclaration(manifest);
  manifest = patchQueries(manifest);
  manifest = patchOrientation(manifest);
  manifest = patchPictureInPicture(manifest);
  writeFileSync(MANIFEST_PATH, manifest, 'utf8');
}

main();
