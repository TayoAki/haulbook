/**
 * Image helpers for the AI calls. Pure JS (jpeg-js) so the API stays a single bundled file.
 * Jev only takes images 280–1568 px a side and at most ~2.46 MP, so larger JPEGs are shrunk first.
 */
import jpeg from 'jpeg-js';

export function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i < b.length - 9) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1];
    const len = (b[i + 2] << 8) | b[i + 3];
    // SOF0..SOF15 (not DHT C4, JPG C8, DAC CC) hold the size
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] };
    i += 2 + len;
  }
  return null;
}

/** Shrink a JPEG so its longer side is at most maxSide (box filter), re-encoded at quality 85. Returns the input if already small. */
export function shrinkJpeg(data: Uint8Array, maxSide = 1500, maxPixels = 2_400_000): Uint8Array {
  const size = jpegSize(data);
  if (!size) return data;
  const scale = Math.min(1, maxSide / Math.max(size.width, size.height), Math.sqrt(maxPixels / (size.width * size.height)));
  if (scale >= 1) return data;
  const src = jpeg.decode(data, { useTArray: true, maxMemoryUsageInMB: 512, maxResolutionInMP: 100 });
  const w = Math.max(1, Math.round(src.width * scale)), h = Math.max(1, Math.round(src.height * scale));
  const out = new Uint8Array(w * h * 4);
  const fx = src.width / w, fy = src.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * fy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * fy));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * fx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * fx));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let o = (yy * src.width + x0) * 4;
        for (let xx = x0; xx < x1; xx++, o += 4) { r += src.data[o]; g += src.data[o + 1]; b += src.data[o + 2]; n++; }
      }
      const d = (y * w + x) * 4;
      out[d] = r / n; out[d + 1] = g / n; out[d + 2] = b / n; out[d + 3] = 255;
    }
  }
  return new Uint8Array(jpeg.encode({ data: out, width: w, height: h }, 85).data);
}
