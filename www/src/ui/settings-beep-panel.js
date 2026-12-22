/**
 * settings-beep-panel.js
 * Ayarlar > Asistan bölümündeki "Bip uyarıları".
 */

import { groupMarkup, rowMarkup, segMarkup, switchMarkup, setSwitch } from './settings-ui.js';
import { getBeepSettings, setBeepSettings, playBeepDemo } from '../core/beeper.js';

export function beepPanelMarkup() {
  return `<p class="sda-set-sub">Bip uyarıları</p>${groupMarkup(`
    ${rowMarkup({ title: 'Hız sınırı bipi', desc: 'Sınıra yaklaşınca aralıklı, aşınca hızlandıkça sıklaşan bip. Sesli asistan kapalıyken de çalar', isSwitch: true, control: switchMarkup('data-beep="speed"') })}
    ${rowMarkup({ title: 'Vites bipi', desc: 'Artır: yükselen ton. Düşür: alçalan ton', isSwitch: true, control: switchMarkup('data-beep="gear"') })}
    ${rowMarkup({ title: 'Bip sesi', stack: true, control: segMarkup('data-beep-volume', [['0.35', 'Kısık'], ['0.65', 'Orta'], ['1', 'Yüksek']]) })}
    ${rowMarkup({ title: 'Örnek dinle', desc: 'Yaklaşma, aşım, vites artır, vites düşür', control: '<button type="button" data-beep-demo class="sda-btn sda-btn--secondary sda-btn--sm">Dinle</button>' })}
  `)}`;
}

/** @param {HTMLElement} container */
export function bindBeepPanel(container) {
  const sync = () => {
    const s = getBeepSettings();
    container.querySelectorAll('[data-beep]').forEach((b) => setSwitch(b, s[b.dataset.beep]));
    container.querySelectorAll('[data-beep-volume]').forEach((b) => {
      if (Number(b.dataset.beepVolume) === s.volume) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
  };
  container.querySelectorAll('[data-beep]').forEach((b) => b.addEventListener('click', () => {
    void setBeepSettings({ [b.dataset.beep]: !getBeepSettings()[b.dataset.beep] });
    sync();
  }));
  container.querySelectorAll('[data-beep-volume]').forEach((b) => b.addEventListener('click', () => {
    void setBeepSettings({ volume: Number(b.dataset.beepVolume) });
    sync();
  }));
  container.querySelector('[data-beep-demo]')?.addEventListener('click', playBeepDemo);
  sync();
}
