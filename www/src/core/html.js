/** Dışarıdan gelen metni (yer adı, kullanıcı girişi) innerHTML içinde güvenle göstermek için kaçışlar. */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
