/**
 * voice-button.js
 * Mikrofon düğmeleri (üst başlık, yatayda Panel, Harita): dokununca bir komut dinlenir, dinlerken düğme renklenir.
 */

import { iconMarkup } from './icons.js';
import { askOnce, onListeningChange } from '../voice/stt.js';

/** @param {string} [className] */
export const micButtonMarkup = (className = '') => `<button type="button" data-mic class="sda-mic ${className}" aria-label="Sesli komut ver" aria-pressed="false">${iconMarkup('mic', { size: 20 })}</button>`;

export function initVoiceButtons() {
  document.querySelector('.sda-topbar .sda-status-dot')?.insertAdjacentHTML('beforebegin', micButtonMarkup());
  document.addEventListener('click', (event) => {
    if (event.target.closest('[data-mic]')) void askOnce();
  });
  onListeningChange((asked) => {
    document.querySelectorAll('[data-mic]').forEach((b) => b.setAttribute('aria-pressed', String(asked)));
  });
}
