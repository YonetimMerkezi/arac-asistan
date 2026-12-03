/**
 * settings-ui.js
 * ---------------------------------------------------------------------------
 * Ayarlar sayfasının ortak yapı taşları: bölüm, satır, anahtar (switch) ve
 * segmentli seçici işaretlemesi. Stiller styles/settings.css'tedir.
 * ---------------------------------------------------------------------------
 */

import { iconMarkup } from './icons.js';

/**
 * @param {string} id
 * @param {string} title
 * @param {string} icon - icons.js'te kayıtlı simge adı.
 * @param {string} inner
 * @returns {string}
 */
export function sectionMarkup(id, title, icon, inner) {
  return `
    <section class="sda-set-sec" id="${id}">
      <h3 class="sda-set-title">${iconMarkup(icon, { size: 16 })}<span>${title}</span></h3>
      ${inner}
    </section>`;
}

/**
 * @param {string} inner - Satırlar.
 * @returns {string}
 */
export function groupMarkup(inner) {
  return `<div class="sda-set-group">${inner}</div>`;
}

/**
 * Anahtar düğmesi. attrs ör. 'data-keep-awake-toggle'.
 * @param {string} attrs
 * @returns {string}
 */
export function switchMarkup(attrs) {
  return `<button type="button" role="switch" aria-checked="false" class="sda-switch" ${attrs}><span class="sda-switch__knob"></span></button>`;
}

/**
 * Başlık + açıklama + sağda kontrol içeren satır.
 * @param {{title: string, desc?: string, control?: string, stack?: boolean, isSwitch?: boolean}} opts
 * @returns {string}
 */
export function rowMarkup({ title, desc = '', control = '', stack = false, isSwitch = false }) {
  const cls = ['sda-set-row', stack ? 'sda-set-row--stack' : '', isSwitch ? 'sda-set-row--switch' : ''].join(' ');
  const text = `<div class="sda-set-row__text"><p class="sda-set-row__title">${title}</p>${desc ? `<p class="sda-set-row__desc">${desc}</p>` : ''}</div>`;
  if (stack) return `<div class="${cls}">${text}${control}</div>`;
  return `<div class="${cls}">${text}${control}</div>`;
}

/**
 * Segmentli seçici. Seçili düğme aria-current="page" taşır.
 * @param {string} attr - ör. 'data-distance'
 * @param {Array<[string, string]>} items - [değer, etiket]
 * @returns {string}
 */
export function segMarkup(attr, items) {
  return `<div class="sda-seg">${items
    .map(([value, label]) => `<button type="button" ${attr}="${value}" class="sda-seg__btn">${label}</button>`)
    .join('')}</div>`;
}

/**
 * Anahtarın durumunu günceller.
 * @param {Element|null} button
 * @param {boolean} enabled
 */
export function setSwitch(button, enabled) {
  button?.setAttribute('aria-checked', enabled ? 'true' : 'false');
}

/**
 * Anahtar içeren satıra dokunulunca anahtarı da tetikler.
 * @param {HTMLElement} root
 */
export function bindSwitchRows(root) {
  root.querySelectorAll('.sda-set-row--switch').forEach((row) => {
    if (row.dataset.rowBound) return;
    row.dataset.rowBound = '1';
    row.addEventListener('click', (event) => {
      if (event.target.closest('.sda-switch')) return;
      row.querySelector('.sda-switch')?.click();
    });
  });
}
