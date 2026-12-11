// Driver-facing text in English and Spanish. The phone's language picks the default; drivers can switch on the Pay tab.
import { getLocales } from 'expo-localization';
import * as SecureStore from 'expo-secure-store';
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';

export type Lang = 'en' | 'es';

const es: Record<string, string> = {
  // GPS arrival times (plan 07)
  "Everything else works. Your taps at each stop still record the time, without GPS. Turn it on in the phone's settings if you change your mind.": "Todo lo demás funciona. Sus toques en cada parada siguen registrando la hora, sin GPS. Actívela en los ajustes del teléfono si cambia de opinión.",
  "HaulBook collects location data to record arrival and departure times at your pickups and deliveries, and to share your truck's location with the broker when your office turns on tracking, even when the app is closed or not in use. Only while you're on a load.": "HaulBook recopila datos de ubicación para registrar las horas de llegada y salida en sus recogidas y entregas, y para compartir la ubicación de su camión con el bróker cuando su oficina activa el rastreo, incluso cuando la app está cerrada o no se está usando. Solo mientras está en una carga.",
  "I'm here": "Ya llegué",
  "Saved on this phone. It sends by itself when you're back in coverage.": "Guardado en este teléfono. Se envía solo cuando vuelva a tener señal.",
  "Allowed all the time": "Permitida todo el tiempo",
  "Arrival and departure at your stops are recorded by themselves. Only while this load is active.": "La llegada y la salida en sus paradas se registran solas. Solo mientras esta carga está activa.",
  "Arrival times for load": "Horas de llegada de la carga",
  "Arrival times from your location": "Horas de llegada con su ubicación",
  "Arrived": "Llegó",
  "Automatic arrival times are on": "Las horas de llegada automáticas están activas",
  "Choose \"Allow all the time\"": "Elegir \"Permitir todo el tiempo\"",
  "Choose \"Always\"": "Elegir \"Siempre\"",
  "Continue": "Continuar",
  "Could not save. Try again.": "No se pudo guardar. Intente de nuevo.",
  "Departure unknown": "Salida desconocida",
  "Detention at": "Detención en",
  "Edited": "Corregido",
  "Fix time": "Corregir hora",
  "From GPS": "Del GPS",
  "GPS-verified": "Verificado por GPS",
  "HaulBook records arrival and departure at your stops while you are on a load.": "HaulBook registra la llegada y la salida en sus paradas mientras está en una carga.",
  "Keep tapping at each stop": "Seguir tocando en cada parada",
  "Last sent": "Último envío",
  "Leaving": "Me voy",
  "Location is no longer recorded for this load.": "Ya no se registra la ubicación de esta carga.",
  "Location is off for HaulBook": "La ubicación está desactivada para HaulBook",
  "Location on for load": "Ubicación activa para la carga",
  "Location settings": "Ajustes de ubicación",
  "Location works in the HaulBook phone app. On the web, your taps record the time only.": "La ubicación funciona en la app de HaulBook del teléfono. En la web, sus toques solo registran la hora.",
  "Location": "Ubicación",
  "Not recording now": "No se registra ahora",
  "Not set up": "Sin configurar",
  "Not verified": "Sin verificar",
  "Off in phone settings": "Desactivada en los ajustes del teléfono",
  "On for load": "Activa para la carga",
  "On the next screen, pick \"Allow all the time\". Or keep tapping \"I'm here\" and \"Leaving\" at each stop.": "En la siguiente pantalla, elija \"Permitir todo el tiempo\". O siga tocando \"Ya llegué\" y \"Me voy\" en cada parada.",
  "One more step for automatic times": "Un paso más para las horas automáticas",
  "Only from pickup to delivery on loads assigned to you. Never off duty, never between loads.": "Solo de la recogida a la entrega en cargas asignadas a usted. Nunca fuera de servicio ni entre cargas.",
  "Only when you tap at a stop": "Solo cuando toca en una parada",
  "Only while you are on a load.": "Solo mientras está en una carga.",
  "Open phone settings": "Abrir ajustes del teléfono",
  "Phone app only": "Solo en la app del teléfono",
  "Phone settings": "Ajustes del teléfono",
  "Pick \"Change to Always Allow\". Or keep tapping \"I'm here\" and \"Leaving\" at each stop.": "Elija \"Cambiar a Permitir siempre\". O siga tocando \"Ya llegué\" y \"Me voy\" en cada parada.",
  "Raw GPS points are deleted after 30 days.": "Los puntos de GPS se borran a los 30 días.",
  "Recording arrival and departure times at your stops.": "Registrando horas de llegada y salida en sus paradas.",
  // Broker tracking link (plan 08)
  "Sharing location with the broker for": "Compartiendo la ubicación con el bróker de la carga",
  "Your office shared this load's location with the broker. It stops by itself at delivery.": "Su oficina compartió la ubicación de esta carga con el bróker. Se detiene sola al entregar.",
  "Location is off on this phone, so the broker sees an old position. Turn it on to share.": "La ubicación está apagada en este teléfono, así que el bróker ve una posición vieja. Actívela para compartir.",
  "Report detention": "Reportar detención",
  "Save the time": "Guardar la hora",
  "Tap \"I'm here\" and \"Leaving\" at each stop. The time is recorded.": "Toque \"Ya llegué\" y \"Me voy\" en cada parada. Se registra la hora.",
  "Tap \"I'm here\" and \"Leaving\" at each stop. Your location is checked once, only when you tap.": "Toque \"Ya llegué\" y \"Me voy\" en cada parada. Su ubicación se revisa una vez, solo cuando toca.",
  "The office sees that you changed it, and why.": "La oficina ve que usted la cambió, y por qué.",
  "This load is finished. Ask the office to change the time.": "Esta carga terminó. Pida a la oficina que cambie la hora.",
  "Why is the recorded time wrong?": "¿Por qué está mal la hora registrada?",
  "Yard next door, not the dock": "Patio de al lado, no el muelle",
  "You changed the GPS times. The office will see both.": "Cambió las horas del GPS. La oficina verá ambas.",
  "Your check-in and check-out times become proof for detention pay.": "Sus horas de entrada y salida sirven de prueba para cobrar la detención.",
  "Your office sees arrival and departure times at stops. A notification shows while it is on.": "Su oficina ve las horas de llegada y salida en las paradas. Se muestra una notificación mientras está activa.",
  "on site, from GPS. Check the times and send it.": "en el lugar, según el GPS. Revise las horas y envíelo.",
  "waiting to send": "esperando para enviar",
  "Pickup": "Recogida",
  "Delivery": "Entrega",
  "Extra pickup": "Recogida extra",
  "Extra drop": "Entrega extra",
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
