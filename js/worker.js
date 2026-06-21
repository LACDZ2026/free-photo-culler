// Photo preview Web Worker.
// RAF: reads only the embedded JPEG preview — never decodes RAW sensor data.
// JPG/JPEG: the file IS the image — its bytes are used directly.
// Two modes: 'thumb' (downscaled ~240px wide) and 'full' (original JPEG bytes).

self.onmessage = async function ({ data }) {
  const { id, file, mode, workerIdx } = data;
  try {
    const jpegBytes = await extractJpeg(file);
    const fullBlob  = new Blob([jpegBytes], { type: 'image/jpeg' });

    if (mode === 'full') {
      self.postMessage({ id, mode, workerIdx, blob: fullBlob });
    } else {
      try {
        const thumbBlob = await downscale(fullBlob, 240);
        self.postMessage({ id, mode, workerIdx, blob: thumbBlob });
      } catch (decodeErr) {
        // Downscale failed — fall back to the full JPEG, rendered on the main thread.
        self.postMessage({ id, mode, workerIdx, blob: fullBlob, fallback: true,
                           error: String(decodeErr && decodeErr.message || decodeErr) });
      }
    }
  } catch (err) {
    self.postMessage({ id, mode, workerIdx, error: String(err && err.message || err) });
  }
};

// ── JPEG acquisition ──────────────────────────────────────────────────────────
// JPG/JPEG: the file IS the image — return its raw bytes (no RAF decoding).
// RAF: extract the embedded JPEG preview (see extractRafJpeg).
async function extractJpeg(file) {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) {
    return new Uint8Array(await file.arrayBuffer());
  }
  return extractRafJpeg(file);
}

// ── RAF parser ──────────────────────────────────────────────────────────────
// Fujifilm RAF header layout:
//   0x00 (0)  : "FUJIFILMCCD-RAW " — 16-byte magic
//   0x10 (16) : Camera model — 48 bytes
//   0x40 (64) : Version string — 4 bytes
//   0x54 (84) : Embedded JPEG offset from file start — uint32 BE
//   0x58 (88) : Embedded JPEG byte length — uint32 BE

async function extractRafJpeg(file) {
  // Read only the 108-byte header first (no need to read the full RAW file).
  const hdrBuf = await file.slice(0, 108).arrayBuffer();
  const hdr    = new DataView(hdrBuf);

  if (readAscii(hdr, 0, 15).startsWith('FUJIFILMCCD-RAW')) {
    const jpegOffset = hdr.getUint32(84, false);
    const jpegSize   = hdr.getUint32(88, false);

    if (jpegOffset >= 108 && jpegSize > 100 && jpegOffset + jpegSize <= file.size) {
      const jpegBuf = await file.slice(jpegOffset, jpegOffset + jpegSize).arrayBuffer();
      const bytes   = new Uint8Array(jpegBuf);
      if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
        return bytes; // Valid JPEG confirmed.
      }
    }
  }

  // Fallback: scan the first 2 MB for any JPEG SOI marker (0xFF 0xD8 0xFF).
  const scanLimit = Math.min(file.size, 2 * 1024 * 1024);
  const scanBuf   = await file.slice(0, scanLimit).arrayBuffer();
  const scan      = new Uint8Array(scanBuf);

  for (let i = 0; i < scan.length - 3; i++) {
    if (scan[i] === 0xFF && scan[i + 1] === 0xD8 && scan[i + 2] === 0xFF) {
      const restBuf = await file.slice(i).arrayBuffer();
      const rest    = new Uint8Array(restBuf);
      // Walk backwards to find the last EOI marker (0xFF 0xD9).
      for (let j = rest.length - 2; j > 0; j--) {
        if (rest[j] === 0xFF && rest[j + 1] === 0xD9) return rest.slice(0, j + 2);
      }
      return rest;
    }
  }

  throw new Error(`No embedded JPEG found in "${file.name}"`);
}

// ── Thumbnail downscaler (OffscreenCanvas) ──────────────────────────────────
async function downscale(blob, maxWidth) {
  const bitmap = await createImageBitmap(blob);
  const scale  = Math.min(1, maxWidth / bitmap.width);
  const w = Math.round(bitmap.width  * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.78 });
}

// ── Helpers ─────────────────────────────────────────────────────────────────
function readAscii(view, offset, length) {
  let s = '';
  for (let i = 0; i < length; i++) s += String.fromCharCode(view.getUint8(offset + i));
  return s;
}
