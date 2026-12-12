// Native: no screen capture (the form attaches a photo from the library or camera instead). Web: screenshot.web.ts.
export const canCaptureScreen = false;
export async function captureScreen(): Promise<string | null> {
  return null;
}
