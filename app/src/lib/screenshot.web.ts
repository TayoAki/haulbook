// Web: capture the current page with html2canvas (loaded only when asked). A JPEG data URL, scaled to at most
// 1600 px wide so it stays well under the server's 3 MB limit. Null when the browser can't (e.g. a cross-origin map).
export const canCaptureScreen = true;
export async function captureScreen(): Promise<string | null> {
  try {
    const html2canvas = (await import('html2canvas')).default;
    const el = document.body;
    const scale = Math.min(1, 1600 / Math.max(1, window.innerWidth));
    const canvas = await html2canvas(el, {
      scale, logging: false, useCORS: true, backgroundColor: '#F4F2EE',
      x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight,
      // Never draw what's typed in password fields.
      onclone: (doc) => doc.querySelectorAll('input[type=password]').forEach((i) => ((i as HTMLInputElement).value = '')),
    });
    let q = 0.75;
    let url = canvas.toDataURL('image/jpeg', q);
    while (url.length > 3.5e6 && q > 0.3) url = canvas.toDataURL('image/jpeg', (q -= 0.15));
    return url;
  } catch {
    return null;
  }
}
