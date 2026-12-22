/**
 * pdf-font.js
 * jsPDF'in yerleşik yazı tipleri ş, ğ, ı, İ ve ₺ harflerini içermez (raporda bozuk çıkıyordu); Türkçe
 * karakterleri içeren DejaVu Sans pakete gömülür ve her raporda bu kullanılır.
 */
import regular from '../../assets/fonts/DejaVuSans-tr.ttf';
import bold from '../../assets/fonts/DejaVuSans-Bold-tr.ttf';

/** @param {import('jspdf').jsPDF} doc @returns {string} autoTable styles.font için yazı tipi adı */
export function useTurkishFont(doc) {
  doc.addFileToVFS('DejaVuSans.ttf', regular);
  doc.addFont('DejaVuSans.ttf', 'DejaVu', 'normal');
  doc.addFileToVFS('DejaVuSans-Bold.ttf', bold);
  doc.addFont('DejaVuSans-Bold.ttf', 'DejaVu', 'bold');
  doc.setFont('DejaVu', 'normal');
  return 'DejaVu';
}
