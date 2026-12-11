// Driver-facing text in English and Spanish. The phone's language picks the default; drivers can switch on the Pay tab.
import { getLocales } from 'expo-localization';
import * as SecureStore from 'expo-secure-store';
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

export type Lang = 'en' | 'es';

const es: Record<string, string> = {
  // trips
  'Hi': 'Hola',
  'On this load': 'En esta carga',
  'Next loads': 'Próximas cargas',
  'Recently delivered': 'Entregadas recientemente',
  'No loads yet': 'Todavía no hay cargas',
  'Your office will assign loads here.': 'Su oficina le asignará cargas aquí.',
  'Pickup number': 'Número de recogida',
  "I've picked up": 'Ya recogí',
  "I've delivered": 'Ya entregué',
  'Scan any paperwork': 'Escanear cualquier documento',
  'Receipts, BOLs, scale tickets. We match it to your load from the text.': 'Recibos, BOL, boletas de báscula. Lo asignamos a su carga por el texto.',
  'Paperwork in': 'Papeles completos',
  'The office needs': 'La oficina necesita',
  'Scan now': 'Escanear ahora',
  'Rescan needed': 'Hay que volver a escanear',
  'Undo': 'Deshacer',
  'Marked delivered by mistake? You can undo for 30 minutes.': '¿Marcó entregado por error? Puede deshacerlo durante 30 minutos.',
  'Marked picked up by mistake? You can undo for 30 minutes.': '¿Marcó recogido por error? Puede deshacerlo durante 30 minutos.',
  'Waiting to send': 'Esperando para enviar',
  'saved on this phone. They send by themselves when you have signal.': 'guardado(s) en este teléfono. Se envían solos cuando haya señal.',
  'Send now': 'Enviar ahora',
  // tabs
  'My loads': 'Mis cargas',
  'Pay': 'Pago',
  // scan
  'Scan paperwork': 'Escanear documentos',
  'Proof of delivery': 'Prueba de entrega',
  'Bill of lading': 'Conocimiento de embarque (BOL)',
  'Lumper receipt': 'Recibo de lumper',
  'Scale ticket': 'Boleta de báscula',
  'Rate confirmation': 'Confirmación de tarifa',
  'Other': 'Otro',
  'Lay the signed POD flat on a dark surface and fill the frame.': 'Ponga la POD firmada sobre una superficie oscura y llene el cuadro.',
  "Make sure the receiver's signature shows.": 'Asegúrese de que se vea la firma de quien recibe.',
  'Add more pages, or tap a page to retake it': 'Agregue más páginas o toque una página para repetirla',
  'Send': 'Enviar',
  'sent': 'enviado',
  'Saved on this phone': 'Guardado en este teléfono',
  "No signal right now. It sends by itself when you're back in coverage.": 'Ahora no hay señal. Se envía solo cuando vuelva la cobertura.',
  'The office reviews it and lets you know if a page needs a rescan.': 'La oficina lo revisa y le avisa si hay que volver a escanear una página.',
  'Done': 'Listo',
  'Report an extra charge': 'Reportar un cargo extra',
  // report
  'Report an extra': 'Reportar un extra',
  'What happened?': '¿Qué pasó?',
  'Time on site': 'Tiempo en el sitio',
  'Checked in': 'Llegada',
  'Left': 'Salida',
  'How many days?': '¿Cuántos días?',
  'Where was the extra stop?': '¿Dónde fue la parada extra?',
  'Amount you paid': 'Monto que pagó',
  'Add the receipt below': 'Agregue el recibo abajo',
  'TONU fee on the cancellation': 'Cargo TONU de la cancelación',
  'Leave empty to use your company rate': 'Déjelo vacío para usar la tarifa de su empresa',
  'By how many minutes?': '¿Cuántos minutos?',
  'Note for the office': 'Nota para la oficina',
  'Who asked, what you were told…': 'Quién lo pidió, qué le dijeron…',
  'Receipt': 'Recibo',
  'Photo (optional)': 'Foto (opcional)',
  'Send to office': 'Enviar a la oficina',
  'sent to the office': 'enviado a la oficina',
  "They'll review it and you'll see it on your Pay tab once approved.": 'Lo revisarán y lo verá en su pestaña de Pago cuando lo aprueben.',
  'Detention': 'Detención',
  'Layover': 'Espera de un día (layover)',
  'Extra stop': 'Parada extra',
  'Fuel': 'Combustible',
  'Early / late pickup': 'Recogida temprana / tarde',
  'Lumper': 'Lumper (descarga)',
  'TONU (truck ordered, not used)': 'TONU (camión pedido, no usado)',
  // statuses, titles
  'Booked': 'Asignada',
  'In transit': 'En camino',
  'Delivered': 'Entregada',
  'Invoiced': 'Facturada',
  'Paid': 'Pagada',
  'Load': 'Carga',
  'Today': 'Hoy',
  'Yesterday': 'Ayer',
  'Tomorrow': 'Mañana',
  // pay
  'Week of': 'Semana del',
  'Load pay': 'Pago por cargas',
  'extras': 'extras',
  'Delivered this week': 'Entregadas esta semana',
  'Extras': 'Extras',
  'Office reviewing': 'La oficina lo revisa',
  'Nothing delivered yet this week': 'Nada entregado esta semana todavía',
  'No extras this week': 'No hay extras esta semana',
  'Sign out': 'Salir',
  'Settlements are paid by the office.': 'La oficina hace los pagos.',
  // pay + sign-in
  'Language': 'Idioma',
  'Phone number': 'Número de teléfono',
  'Your office gives you a 4–8 digit PIN': 'Su oficina le da un PIN de 4 a 8 dígitos',
  'Sign in': 'Entrar',
  'You drive for more than one carrier. Pick one.': 'Usted maneja para más de una empresa. Elija una.',
  // pay statements
  'This week so far': 'Esta semana hasta ahora',
  'Pay statements': 'Estados de pago',
  'No statements yet': 'Todavía no hay estados de pago',
  'The office approves a statement each week. It shows up here.': 'La oficina aprueba un estado de pago cada semana. Aparece aquí.',
  'Statement': 'Estado de pago',
  'Pay week': 'Semana de pago',
  'Approved': 'Aprobado',
  'Paid on': 'Pagado el',
  'Not paid yet': 'Todavía no pagado',
  'Gross pay': 'Pago bruto',
  'Reimbursements (not pay)': 'Reembolsos (no es pago)',
  'Deductions': 'Deducciones',
  'Adjustments': 'Ajustes',
  'Net pay': 'Pago neto',
  'Team load pay': 'Pago por carga en equipo',
  'Fuel reimbursement': 'Reembolso de combustible',
  'Lumper reimbursement': 'Reembolso de lumper',
  'TONU': 'TONU (camión pedido, no usado)',
  'Advance': 'Adelanto',
  'Escrow': 'Fondo de garantía (escrow)',
  'Charge-back': 'Cargo descontado',
  'Recurring deduction': 'Deducción semanal',
  'Adjustment': 'Ajuste',
  'Rated freight bill': 'Factura de flete con tarifa',
  'Download PDF': 'Descargar PDF',
  'Escrow balance': 'Saldo del fondo de garantía',
  'Deposit': 'Depósito',
  'Withdrawal': 'Retiro',
  'Returned': 'Devuelto',
  'direct deposit': 'depósito directo',
  'check': 'cheque',
  'payroll': 'nómina',
  'other': 'otro',
  'Your carrier pays this statement. Questions? Call the office.': 'Su transportista paga este estado. ¿Preguntas? Llame a la oficina.',
  // notifications and updates
  'Turn on notifications': 'Active las notificaciones',
  'Get a message when the office assigns a load, changes one, or needs paperwork. No pay amounts are shown.': 'Reciba un aviso cuando la oficina le asigne una carga, la cambie o necesite papeles. No se muestran montos.',
  'Turn on': 'Activar',
  'Not now': 'Ahora no',
  'Notifications are off': 'Las notificaciones están apagadas',
  'Turn them on in your phone settings to hear about new loads.': 'Actívelas en los ajustes del teléfono para saber de cargas nuevas.',
  'Open settings': 'Abrir ajustes',
  'Update HaulBook': 'Actualice HaulBook',
  'This version is too old to work with the server. Update to keep scanning and getting loads.': 'Esta versión es muy antigua para el servidor. Actualice para seguir escaneando y recibiendo cargas.',
  'Update': 'Actualizar',
  'Open the App Store or Google Play and update HaulBook.': 'Abra App Store o Google Play y actualice HaulBook.',
  'Version': 'Versión',
  // e-signed POD (receiver signs on this phone)
  'Receiver signs on this phone': 'El receptor firma en este teléfono',
  'No paper: make a delivery receipt': 'Sin papel: hacer un recibo de entrega',
  'Receiver signs': 'Firma del receptor',
  'Nothing to sign': 'No hay nada que firmar',
  'Back': 'Atrás',
  'Cancel': 'Cancelar',
  'page': 'página',
  'pages': 'páginas',
  'Hand the phone to the receiver': 'Entregue el teléfono al receptor',
  'Delivery receipt made from the load': 'Recibo de entrega hecho con los datos de la carga',
  'Hand over': 'Entregar',
  "Receiver won't sign": 'El receptor no quiere firmar',
  'Refused to sign': 'Se negó a firmar',
  'The office sees this right away. Their POD request stays open.': 'La oficina lo ve enseguida. Su pedido de POD sigue abierto.',
  "Receiver's name": 'Nombre del receptor',
  'Reason': 'Motivo',
  'Company policy: paper only': 'Política de la empresa: solo papel',
  'No one to sign': 'No hay quien firme',
  'Disputes the load': 'No está de acuerdo con la carga',
  'No time': 'No tiene tiempo',
  'What they said': 'Lo que dijo',
  'Save refusal': 'Guardar la negativa',
  'Sending…': 'Enviando…',
  'Refusal saved': 'Negativa guardada',
  'Signed by': 'Firmado por',
  'The office has it. They will tell you what they need.': 'La oficina ya lo tiene. Le dirán qué necesitan.',
  'The office has the signed POD.': 'La oficina tiene el POD firmado.',
  'Upload failed. Try again when you have signal.': 'No se pudo enviar. Intente de nuevo cuando tenga señal.',
};

const listeners = new Set<() => void>();
const KEY = 'haulbook.lang';
function deviceLang(): Lang {
  try {
    const saved = Platform.OS === 'web' ? globalThis.localStorage?.getItem(KEY) : null;
    if (saved === 'en' || saved === 'es') return saved;
    return getLocales()[0]?.languageCode === 'es' ? 'es' : 'en';
  } catch {
    return 'en';
  }
}
let lang: Lang = deviceLang();

export function setLang(l: Lang) {
  lang = l;
  try {
    if (Platform.OS === 'web') globalThis.localStorage?.setItem(KEY, l);
    else SecureStore.setItemAsync(KEY, l).catch(() => {});
  } catch { /* private mode */ }
  listeners.forEach((f) => f());
}
// Native: restore the driver's saved choice.
if (Platform.OS !== 'web') SecureStore.getItemAsync(KEY).then((v) => { if ((v === 'en' || v === 'es') && v !== lang) { lang = v; listeners.forEach((f) => f()); } }).catch(() => {});
export const getLang = () => lang;

/** Translate a driver-facing string. Unknown strings fall back to English. */
export const t = (s: string) => (lang === 'es' ? es[s] ?? s : s);

/** Re-render when the language changes. Returns t for convenience. */
export function useLang() {
  const l = useSyncExternalStore((f) => { listeners.add(f); return () => listeners.delete(f); }, () => lang, () => lang);
  return { lang: l, t, setLang };
}
