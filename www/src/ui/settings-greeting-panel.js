/**
 * settings-greeting-panel.js
 * ---------------------------------------------------------------------------
 * Ayarlar ekranındaki "Karşılama Mesajı" bölümü: sesli okuma açık/kapalı
 * anahtarı + hangi bilgilerin söyleneceğini seçen onay kutuları.
 * ---------------------------------------------------------------------------
 */

import { setSwitch, switchMarkup, rowMarkup, bindSwitchRows } from './settings-ui.js';
import {
  isGreetingSpoken,
  setGreetingSpoken,
  getGreetingFields,
  setGreetingFields,
  GREETING_FIELD_OPTIONS,
} from '../core/greeting-preferences-store.js';

/**
 * @param {HTMLElement} container
 */
export function bindGreetingPanel(container) {
  bindSpokenToggle(container);
  bindFieldCheckboxes(container);
}

/**
 * @param {HTMLElement} container
 */
function bindSpokenToggle(container) {
  const button = container.querySelector('[data-greeting-spoken-toggle]');
  if (!button) return;

  const updateLabel = (enabled) => setSwitch(button, enabled);

  updateLabel(isGreetingSpoken());

  button.addEventListener('click', async () => {
    const next = !isGreetingSpoken();
    await setGreetingSpoken(next);
    updateLabel(next);
  });
}

/**
 * @param {HTMLElement} container
 */
function bindFieldCheckboxes(container) {
  const listEl = container.querySelector('[data-greeting-fields-list]');
  if (!listEl) return;

  const selected = new Set(getGreetingFields());

  listEl.innerHTML = GREETING_FIELD_OPTIONS.map(({ field, label }) =>
    rowMarkup({ title: label, isSwitch: true, control: switchMarkup(`data-greeting-field="${field}"`) })).join('');
  listEl.querySelectorAll('[data-greeting-field]').forEach((toggle) => {
    setSwitch(toggle, selected.has(toggle.getAttribute('data-greeting-field')));
  });
  bindSwitchRows(listEl);

  listEl.querySelectorAll('[data-greeting-field]').forEach((toggle) => {
    toggle.addEventListener('click', async () => {
      const field = toggle.getAttribute('data-greeting-field');
      if (selected.has(field)) selected.delete(field);
      else selected.add(field);
      setSwitch(toggle, selected.has(field));
      await setGreetingFields([...selected]);
    });
  });
}
