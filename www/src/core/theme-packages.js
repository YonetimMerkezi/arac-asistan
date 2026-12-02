/**
 * theme-packages.js
 * ---------------------------------------------------------------------------
 * Tema PAKETİ kaydı - saf veri.
 *
 * Bir "paket", theme.css'teki token sistemine (--sda-accent-hue ve
 * --sda-accent-hue-2) uygulanacak bir renk ön ayarı + isteğe bağlı bir
 * "stil" anahtarıdır (data-style özniteliği ile theme.css'te ek görsel
 * kurallar - ör. neon parlama efekti - tetiklenir).
 *
 * YENİ PAKET EKLEMEK: Bu diziye bir nesne eklemek yeterlidir - theme-manager.js
 * ve settings-view.js hiç değişmez (Open/Closed prensibi). Yeni bir görsel
 * KARAKTER (ör. "neon" parlama gibi) gerekiyorsa theme.css'e
 * `[data-style="yeni-id"]` altında birkaç kural eklemek yeterlidir.
 * ---------------------------------------------------------------------------
 */

/**
 * @typedef {Object} ThemePackage
 * @property {string} id
 * @property {string} label - Türkçe görünen ad.
 * @property {number} accentHue - 0-360, birincil vurgu rengi.
 * @property {number} accentHue2 - 0-360, ikincil vurgu rengi.
 * @property {string} styleId - base.css'te `[data-style="..."]` ile eşleşir.
 * @property {'light'|'dark'} [baseTheme] - Varsa, paket bu temayı zorlar (ör. Açık Gündüz her zaman açık).
 */

/** @type {ThemePackage[]} */
export const THEME_PACKAGES = [
  {
    id: 'gece-cami',
    label: 'Gece Camı (Kehribar)',
    accentHue: 36,
    accentHue2: 187,
    styleId: 'gece-cami',
  },
  {
    id: 'gunduz',
    label: 'Açık Gündüz (Camgöbeği)',
    accentHue: 188,
    accentHue2: 28,
    styleId: 'gunduz',
    baseTheme: 'light',
  },
  {
    id: 'yaris',
    label: 'Yarış Karbon (Kırmızı)',
    accentHue: 4,
    accentHue2: 160,
    styleId: 'yaris',
    baseTheme: 'dark',
  },
];

/** @type {string} Varsayılan paket id'si. */
export const DEFAULT_PACKAGE_ID = 'gece-cami';

/**
 * Bir paket id'sine karşılık gelen tanımı döndürür.
 * @param {string} id
 * @returns {ThemePackage}
 */
export function getThemePackage(id) {
  return THEME_PACKAGES.find((p) => p.id === id) ?? THEME_PACKAGES[0];
}
