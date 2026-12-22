/**
 * settings-gear-panel.js
 * ---------------------------------------------------------------------------
 * Ayarlar > Araç bölümündeki "Vites" ayarları: vites türü, sayısı, yakıt, sesli öneri ve öğrenme durumu.
 * ---------------------------------------------------------------------------
 */

import { groupMarkup, rowMarkup, segMarkup, switchMarkup, setSwitch } from './settings-ui.js';
import { getEngineCc, setEngineCc } from '../fuel/instant-consumption.js';
import { getGearSettings, setGearSettings, getGearState, onGearChange, resetGearLearning } from '../core/gear-advisor.js';

/** Ayar adı -> değerin metinden çevrilmesi. */
const SEGMENTS = { transmission: String, fuel: String, gearCount: Number, shift: Number };

export function gearPanelMarkup() {
  return `<p class="sda-set-sub">Vites</p>${groupMarkup(`
    ${rowMarkup({ title: 'Vites türü', desc: 'Otomatik ve CVT araçlarda vites takibi kapanır', stack: true, control: segMarkup('data-gear-transmission', [['manual', 'Manuel'], ['auto', 'Otomatik']]) })}
    <div data-gear-manual>
      ${rowMarkup({ title: 'Vitesi artır / düşür de', desc: 'Yalnızca vites değiştirmen gerektiğinde konuşur', isSwitch: true, control: switchMarkup('data-gear-advice') })}
      ${rowMarkup({ title: 'Her vites değişimini söyle', desc: '"Üçüncü vites" gibi', isSwitch: true, control: switchMarkup('data-gear-announce') })}
      ${rowMarkup({ title: 'Yakıt', desc: 'Dizelde vites daha düşük devirde değiştirilir', stack: true, control: segMarkup('data-gear-fuel', [['petrol', 'Benzin / LPG'], ['diesel', 'Dizel']]) })}
      ${rowMarkup({ title: 'İleri vites sayısı', stack: true, control: segMarkup('data-gear-gearCount', [['0', 'Kendisi bulsun'], ['5', '5'], ['6', '6']]) })}
      ${rowMarkup({ title: 'Numara düzeltme', desc: 'Görünen vites gerçeğinden hep bir eksikse +1, bir fazlaysa −1 seç', stack: true, control: segMarkup('data-gear-shift', [['-1', '−1'], ['0', 'Yok'], ['1', '+1']]) })}
      <div class="sda-set-row">
        <div class="sda-set-row__text"><p class="sda-set-row__title">Öğrenme durumu</p><p class="sda-set-row__desc" data-gear-status></p></div>
        <button type="button" data-gear-reset class="sda-btn sda-btn--secondary sda-btn--sm">Sıfırla</button>
      </div>
    </div>
  `)}
  ${groupMarkup(rowMarkup({ title: 'Motor hacmi (cm³)', desc: 'Örneğin 1.4 motor için 1400. Hava akış sensörü olmayan araçta tüketim bununla tahmin edilir', control: '<input type="number" inputmode="numeric" data-engine-cc class="sda-select" placeholder="1400" aria-label="Motor hacmi" style="width:92px">' }))}`;
}

let unsubscribe = null;

/** @param {HTMLElement} container */
export function bindGearPanel(container) {
  const manual = container.querySelector('[data-gear-manual]');
  const sync = () => {
    const s = getGearSettings();
    for (const name of Object.keys(SEGMENTS)) {
      container.querySelectorAll(`[data-gear-${name}]`).forEach((b) => {
        if (b.getAttribute(`data-gear-${name}`) === String(s[name])) b.setAttribute('aria-current', 'page');
        else b.removeAttribute('aria-current');
      });
    }
    setSwitch(container.querySelector('[data-gear-advice]'), s.advice);
    setSwitch(container.querySelector('[data-gear-announce]'), s.announce);
    if (manual) manual.hidden = s.transmission !== 'manual';
  };
  const showStatus = () => {
    const { ready, progress } = getGearState();
    const text = ready ? 'Aracının vites oranları öğrenildi. Başka araca takarsan sıfırla.' : `Normal sürüşte kendisi öğrenir (%${Math.round(progress * 100)})`;
    const el = container.querySelector('[data-gear-status]');
    if (el && el.textContent !== text) el.textContent = text;
  };

  for (const [name, parse] of Object.entries(SEGMENTS)) {
    container.querySelectorAll(`[data-gear-${name}]`).forEach((b) => b.addEventListener('click', () => {
      void setGearSettings({ [name]: parse(b.getAttribute(`data-gear-${name}`)) });
      sync();
    }));
  }
  for (const name of ['advice', 'announce']) {
    container.querySelector(`[data-gear-${name}]`)?.addEventListener('click', () => { void setGearSettings({ [name]: !getGearSettings()[name] }); sync(); });
  }
  const reset = container.querySelector('[data-gear-reset]');
  reset?.addEventListener('click', async () => {
    if (!reset.dataset.sure) { reset.dataset.sure = '1'; reset.textContent = 'Emin misin?'; return; }
    delete reset.dataset.sure;
    reset.textContent = 'Sıfırla';
    await resetGearLearning();
  });
  const cc = container.querySelector('[data-engine-cc]');
  if (cc) {
    cc.value = getEngineCc() ?? '';
    cc.addEventListener('change', async () => { await setEngineCc(Number(cc.value)); cc.value = getEngineCc() ?? ''; });
  }
  sync();
  unsubscribe?.();
  unsubscribe = onGearChange(showStatus);
}
