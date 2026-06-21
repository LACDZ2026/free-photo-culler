// Free Photo Culler — main application.
// 100% client-side. Nothing leaves the user's machine.
'use strict';

// ── Constants ────────────────────────────────────────────────────────────────
const WORKER_COUNT         = 4;
// Every supported photo type. RAF = Fujifilm RAW (embedded-JPEG extraction);
// JPG/JPEG = the file IS the image (loaded directly). Matching is case-insensitive.
const SUPPORTED_EXTENSIONS = ['.raf', '.jpg', '.jpeg'];

function isSupportedFile(name) {
  const n = (name || '').toLowerCase();
  return SUPPORTED_EXTENSIONS.some(ext => n.endsWith(ext));
}

// 1×1 transparent GIF — used as an empty <img> source so the browser never shows
// a broken-image icon while a preview is still loading or has been cleared.
const TRANSPARENT_PX = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

// ── Worker source (inlined as blob URL — file:// null-origin workaround) ─────
// worker.js on disk is the canonical readable copy; this string is the runtime
// version. Keep them in sync when editing the extraction or EXIF logic.
const WORKER_SOURCE = `
'use strict';

self.onmessage = async function ({ data }) {
  const { id, file, mode, workerIdx } = data;
  try {
    const jpegBytes = await extractJpeg(file);
    const fullBlob  = new Blob([jpegBytes], { type: 'image/jpeg' });
    if (mode === 'full') {
      const exif = parseExif(jpegBytes);
      self.postMessage({ id, mode, workerIdx, blob: fullBlob, exif });
    } else {
      try {
        const thumbBlob = await downscale(fullBlob, 240);
        self.postMessage({ id, mode, workerIdx, blob: thumbBlob });
      } catch (decodeErr) {
        // createImageBitmap/OffscreenCanvas failed (transient OOM, unusual encoding,
        // very large dimensions). Hand the full JPEG to the main thread to render
        // directly via <img> — the browser decoder is more lenient and applies EXIF
        // orientation. Never a permanent ERR just because downscale failed here.
        self.postMessage({ id, mode, workerIdx, blob: fullBlob, fallback: true,
                           error: String(decodeErr && decodeErr.message || decodeErr) });
      }
    }
  } catch (err) {
    self.postMessage({ id, mode, workerIdx, error: String(err && err.message || err) });
  }
};

// ── JPEG acquisition ──────────────────────────────────────────────────────────
// JPG/JPEG: the file IS the image — read its bytes directly, no RAF decoding.
// RAF: extract the embedded JPEG preview (see extractRafJpeg).
async function extractJpeg(file) {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) {
    return new Uint8Array(await file.arrayBuffer());
  }
  return extractRafJpeg(file);
}

// ── RAF embedded-JPEG extraction ──────────────────────────────────────────────
// Reads only the 108-byte RAF header to find the JPEG offset,
// then slices just that chunk — never reads raw sensor data.
async function extractRafJpeg(file) {
  const hdrBuf = await file.slice(0, 108).arrayBuffer();
  const hdr    = new DataView(hdrBuf);
  if (readAscii(hdr, 0, 15).startsWith('FUJIFILMCCD-RAW')) {
    const off  = hdr.getUint32(84, false);
    const size = hdr.getUint32(88, false);
    if (off >= 108 && size > 100 && off + size <= file.size) {
      const b = new Uint8Array(await file.slice(off, off + size).arrayBuffer());
      if (b[0] === 0xFF && b[1] === 0xD8) return b;
    }
  }
  // Fallback: scan first 2 MB for JPEG SOI marker.
  const scan = new Uint8Array(await file.slice(0, Math.min(file.size, 2097152)).arrayBuffer());
  for (let i = 0; i < scan.length - 3; i++) {
    if (scan[i] === 0xFF && scan[i+1] === 0xD8 && scan[i+2] === 0xFF) {
      const rest = new Uint8Array(await file.slice(i).arrayBuffer());
      for (let j = rest.length - 2; j > 0; j--) {
        if (rest[j] === 0xFF && rest[j+1] === 0xD9) return rest.slice(0, j + 2);
      }
      return rest;
    }
  }
  throw new Error('No embedded JPEG in "' + file.name + '"');
}

// ── Thumbnail downscaler (OffscreenCanvas) ────────────────────────────────────
async function downscale(blob, maxW) {
  const bmp   = await createImageBitmap(blob);
  const scale = Math.min(1, maxW / bmp.width);
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return c.convertToBlob({ type: 'image/jpeg', quality: 0.78 });
}

// ── EXIF parser — pure bytes, no dependencies ─────────────────────────────────
// Parses the TIFF-encoded EXIF block from the JPEG APP1 segment.
function parseExif(jpegBytes) {
  let i = 2;
  while (i + 4 < jpegBytes.length) {
    if (jpegBytes[i] !== 0xFF) break;
    const marker = jpegBytes[i+1];
    const segLen = (jpegBytes[i+2] << 8) | jpegBytes[i+3];
    if (marker === 0xE1 && segLen >= 8 &&
        jpegBytes[i+4]===69 && jpegBytes[i+5]===120 &&  // Ex
        jpegBytes[i+6]===105 && jpegBytes[i+7]===102 && // if
        jpegBytes[i+8]===0   && jpegBytes[i+9]===0) {   // \\0\\0
      return parseTiff(jpegBytes, i + 10);
    }
    if (marker === 0xDA || segLen < 2) break;
    i += 2 + segLen;
  }
  return {};
}

function parseTiff(data, base) {
  if (base + 8 > data.length) return {};
  const le = data[base] === 0x49; // 'I' = Intel/little-endian
  const u16 = o => le ? (data[base+o] | data[base+o+1]<<8) : (data[base+o]<<8 | data[base+o+1]);
  const u32 = o => le
    ? ((data[base+o] | data[base+o+1]<<8 | data[base+o+2]<<16 | data[base+o+3]<<24) >>> 0)
    : (((data[base+o]<<24 | data[base+o+1]<<16 | data[base+o+2]<<8 | data[base+o+3]) >>> 0));
  if (u16(2) !== 42) return {};

  const raw = {};
  function readIFD(ifdOff) {
    if (ifdOff + 2 > data.length - base) return;
    const n = u16(ifdOff);
    if (n < 1 || n > 500) return;
    for (let i = 0; i < n; i++) {
      const e = ifdOff + 2 + i * 12;
      if (base + e + 12 > data.length) break;
      const tag = u16(e), type = u16(e+2), count = u32(e+4);
      if (tag === 0x8769) { readIFD(u32(e+8)); continue; }
      try { raw[tag] = readVal(e+8, type, count); } catch(_) {}
    }
  }
  function readVal(valOff, type, count) {
    const sizes = [0,1,1,2,4,8,1,1,2,4,8];
    const sz = (sizes[type]||1) * count;
    const vo = sz > 4 ? u32(valOff) : valOff;
    const rat  = o => { const n=u32(o),d=u32(o+4); return d?n/d:0; };
    const srat = o => { const s=v=>v>0x7FFFFFFF?v-0x100000000:v; const n=s(u32(o)),d=s(u32(o+4)); return d?n/d:0; };
    if (type===2) { let s=''; for(let k=0;k<count&&base+vo+k<data.length;k++){if(!data[base+vo+k])break;s+=String.fromCharCode(data[base+vo+k]);} return s.trim(); }
    if (type===3) return count===1?u16(vo):Array.from({length:count},(_,k)=>u16(vo+k*2));
    if (type===4) return count===1?u32(vo):Array.from({length:count},(_,k)=>u32(vo+k*4));
    if (type===5) return count===1?rat(vo):Array.from({length:count},(_,k)=>rat(vo+k*8));
    if (type===9) { const v=u32(vo); return v>0x7FFFFFFF?v-0x100000000:v; }
    if (type===10)return count===1?srat(vo):srat(vo);
    return null;
  }
  readIFD(u32(4));
  return formatExif(raw);
}

const _MTR = {1:'Average',2:'Center-weighted',3:'Spot',4:'Multi-spot',5:'Pattern',6:'Partial'};
const _PRG = {1:'Manual',2:'Normal program',3:'Aperture priority',4:'Shutter priority',5:'Creative',6:'Action',7:'Portrait',8:'Landscape'};
const _ORI = {1:'Normal',3:'180°',6:'90° CW',8:'90° CCW'};
const _WB  = {0:'Auto',1:'Manual',2:'Auto bracket'};

function formatExif(t) {
  const g=tag=>t[tag], exp=g(0x829A), fn=g(0x829D), fl=g(0x920A), iso=g(0x8827), bv=g(0x9204);
  return {
    make:        g(0x010F)||null,
    model:       g(0x0110)||null,
    dateTime:    g(0x9003)||g(0x0132)||null,
    width:       g(0xA002)||g(0x0100)||null,
    height:      g(0xA003)||g(0x0101)||null,
    orientation: _ORI[g(0x0112)]||null,
    exposure:    exp!=null?(exp>=1?Math.round(exp)+'s':'1/'+Math.round(1/exp)+'s'):null,
    aperture:    fn!=null?'f/'+fn.toFixed(1):null,
    iso:         iso!=null?'ISO '+(Array.isArray(iso)?iso[0]:iso):null,
    focalLength: fl!=null?Math.round(fl)+'mm':null,
    focal35:     g(0xA405)!=null?g(0xA405)+'mm':null,
    bias:        bv!=null?(bv>=0?'+':'')+bv.toFixed(1)+' EV':null,
    metering:    _MTR[g(0x9207)]||null,
    flash:       g(0x9209)!=null?((g(0x9209)&1)?'Fired':'Did not fire'):null,
    colorSpace:  g(0xA001)===1?'sRGB':null,
    lensModel:   g(0xA434)||null,
    expProgram:  _PRG[g(0x8822)]||null,
    whiteBalance:_WB[g(0xA403)]||null,
  };
}

function readAscii(view, off, len) {
  let s=''; for(let i=0;i<len;i++) s+=String.fromCharCode(view.getUint8(off+i)); return s;
}
`;

function makeWorkerBlobURL() {
  return URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'application/javascript' }));
}

// ── Application state ────────────────────────────────────────────────────────
const state = {
  files:           [],
  filteredIndices: [],
  currentFileIndex: -1,
  filter:          null,
  ratings:         {},
  folderKey:       '',
  thumbUrls:       {},
  fullUrls:        {},
  exifData:        {},
  compareSet:       new Set(),
  compareZooms:     {},
  pendingKeys:      new Set(),
  retryCounts:      {},      // `${id}:${mode}` -> attempts, for transient-failure retry
  previewZoom:      1.0,
  panX:             0,
  panY:             0,
  stripZoom:        7,
  infoOpen:         false,
  inFullscreen:     false,
  brighten:         false,   // fullscreen view-only brightness boost (non-destructive)
  lastCheckedThumb: null,
};

// ── Worker pool ──────────────────────────────────────────────────────────────
const workers      = [];
const workerBusy   = [];
const extractQueue = [];

function initWorkers() {
  const blobURL = makeWorkerBlobURL();
  for (let i = 0; i < WORKER_COUNT; i++) {
    const idx = i;
    const w   = new Worker(blobURL);
    w.onmessage = ({ data }) => { workerBusy[idx] = false; handleWorkerResult(data); drainQueue(); };
    w.onerror   = ()          => { workerBusy[idx] = false; drainQueue(); };
    workers.push(w);
    workerBusy.push(false);
  }
}

function enqueue(fileIndex, mode, priority = 'low') {
  if (mode === 'thumb' && state.thumbUrls[fileIndex]) return;
  if (mode === 'full'  && state.fullUrls[fileIndex])  return;
  const key = `${fileIndex}:${mode}`;
  if (state.pendingKeys.has(key)) return;
  state.pendingKeys.add(key);
  const task = { id: fileIndex, file: state.files[fileIndex], mode };
  if (priority === 'high') extractQueue.unshift(task);
  else                     extractQueue.push(task);
  drainQueue();
}

function drainQueue() {
  for (let i = 0; i < WORKER_COUNT; i++) {
    if (!workerBusy[i] && extractQueue.length > 0) {
      const task    = extractQueue.shift();
      workerBusy[i] = true;
      workers[i].postMessage({ id: task.id, file: task.file, mode: task.mode, workerIdx: i });
    }
  }
}

function markThumbError(id, reason) {
  const name = state.files[id]?.name || `#${id}`;
  console.error(`Photo Culler: preview failed for "${name}" — ${reason || 'undecodable image'}`);
  const slot = document.querySelector(`.thumb-slot[data-file-index="${id}"]`);
  if (!slot) return;
  let ph = slot.querySelector('.thumb-placeholder');
  if (!ph) { // placeholder was removed when we optimistically showed the image
    ph = document.createElement('div');
    ph.className = 'thumb-placeholder';
    slot.appendChild(ph);
  }
  ph.textContent = 'ERR';
  ph.title = String(reason || '');
}

function handleWorkerResult({ id, mode, blob, exif, error, fallback }) {
  state.pendingKeys.delete(`${id}:${mode}`);

  // Genuine extraction failure (not a recoverable downscale-fallback). Retry once
  // for transient causes (e.g. memory contention across the worker pool) before
  // surfacing the real error to the console.
  if (error && !fallback) {
    const rk    = `${id}:${mode}`;
    const tries = state.retryCounts[rk] || 0;
    if (tries < 1) {
      state.retryCounts[rk] = tries + 1;
      console.warn(`Photo Culler: retrying ${mode} for "${state.files[id]?.name || id}" — ${error}`);
      enqueue(id, mode, 'high');
      return;
    }
    if (mode === 'thumb') markThumbError(id, error);
    else console.error(`Photo Culler: full preview failed for "${state.files[id]?.name || id}" — ${error}`);
    return;
  }

  const url = URL.createObjectURL(blob);
  if (mode === 'thumb') {
    // `fallback` means the worker couldn't downscale and sent the FULL JPEG instead;
    // the browser renders it directly (and applies EXIF orientation). Verify it
    // actually decodes — only mark ERR if even the full image won't render.
    if (fallback) {
      console.warn(`Photo Culler: thumbnail downscale failed for "${state.files[id]?.name || id}" — using full image. (${error})`);
    }
    state.thumbUrls[id] = url;
    const slot = document.querySelector(`.thumb-slot[data-file-index="${id}"]`);
    if (slot) {
      const img    = slot.querySelector('.thumb-img');
      img.onload   = () => { img.hidden = false; slot.querySelector('.thumb-placeholder')?.remove(); };
      img.onerror  = () => {
        URL.revokeObjectURL(url);
        delete state.thumbUrls[id];
        img.hidden = true;
        markThumbError(id, error || 'image failed to render');
      };
      img.src = url;
    }
    // Fill any pending mini-strip images for this file.
    document.querySelectorAll(`.mini-pending[data-file-index="${id}"]`).forEach(el => {
      el.src = url;
      el.classList.remove('mini-pending');
    });
  } else {
    if (state.fullUrls[id]) URL.revokeObjectURL(state.fullUrls[id]);
    state.fullUrls[id] = url;
    if (exif) state.exifData[id] = exif;
    if (id === state.currentFileIndex) {
      applyFullPreview(id);
      if (state.infoOpen) refreshInfoPanel();
    }
    // Update comparison view if this image is being compared.
    if (state.compareSet.has(id)) {
      const img = document.querySelector(`.compare-item[data-file-index="${id}"] .compare-img`);
      if (img) img.src = url;
    }
    // Update fullscreen if open.
    if (state.inFullscreen) {
      const fsImg = document.querySelector(`.fs-slide[data-file-index="${id}"] img`);
      if (fsImg) fsImg.src = url;
    }
  }
}

// ── Folder access ────────────────────────────────────────────────────────────
async function openFolder() {
  if ('showDirectoryPicker' in window) {
    try {
      const dir   = await window.showDirectoryPicker({ mode: 'read' });
      const files = [];
      for await (const entry of dir.values()) {
        if (entry.kind !== 'file') continue;
        if (!isSupportedFile(entry.name)) continue;
        files.push(await entry.getFile());
      }
      files.sort((a, b) => a.name.localeCompare(b.name));
      if (!files.length) { showBanner('No supported photos found in that folder (RAF, JPG).'); return; }
      loadFiles(files, dir.name);
    } catch (err) { if (err.name !== 'AbortError') console.error(err); }
  } else {
    // Safari / Firefox / Brave fallback: multi-file picker.
    const input    = document.createElement('input');
    input.type     = 'file';
    input.multiple = true;
    input.accept   = '.raf,.RAF,.jpg,.JPG,.jpeg,.JPEG,image/jpeg';
    input.onchange = () => {
      const files = Array.from(input.files)
        .filter(f => isSupportedFile(f.name))
        .sort((a, b) => a.name.localeCompare(b.name));
      if (!files.length) { showBanner('No supported photos selected (RAF, JPG).'); return; }
      loadFiles(files, 'selected-files');
    };
    input.click();
  }
}

function handleDrop(e) {
  e.preventDefault();
  document.getElementById('drop-zone').classList.remove('drag-over');
  const items = Array.from(e.dataTransfer.items || []);
  const files = [];
  const proms = [];
  for (const item of items) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (!entry) continue;
    if (entry.isDirectory) proms.push(collectDir(entry, files));
    else if (isSupportedFile(entry.name)) {
      const f = item.getAsFile(); if (f) files.push(f);
    }
  }
  Promise.all(proms).then(() => {
    files.sort((a, b) => a.name.localeCompare(b.name));
    if (!files.length) { showBanner('No supported photos in dropped folder (RAF, JPG).'); return; }
    loadFiles(files, 'dropped-folder');
  });
}

function collectDir(dir, out) {
  return new Promise(res => {
    const rd = dir.createReader();
    const read = () => rd.readEntries(entries => {
      if (!entries.length) { res(); return; }
      Promise.all(entries.map(e =>
        e.isFile && isSupportedFile(e.name)
          ? new Promise(r => e.getFile(f => { out.push(f); r(); }, r))
          : Promise.resolve()
      )).then(read);
    });
    read();
  });
}

// ── File loading ─────────────────────────────────────────────────────────────
function loadFiles(files, folderName) {
  Object.values(state.thumbUrls).forEach(URL.revokeObjectURL);
  Object.values(state.fullUrls).forEach(URL.revokeObjectURL);
  extractQueue.length = 0;
  state.pendingKeys.clear();
  state.retryCounts = {};
  state.compareSet.clear();
  state.compareZooms = {};
  state.lastCheckedThumb = null;
  updateDeselectBtn();

  state.files            = files;
  state.thumbUrls        = {};
  state.fullUrls         = {};
  state.exifData         = {};
  state.folderKey        = `photo-culler:${folderName}`;
  state.ratings          = loadRatings(state.folderKey);
  state.filter           = null;
  state.currentFileIndex = -1;
  state.infoOpen         = false;

  const savedCount = Object.keys(state.ratings).length;

  rebuildFilter();
  renderStrip();
  showCullingUI();
  updateSidebarCounts();
  closeInfoPanel();
  hideCompareView();

  if (state.filteredIndices.length > 0) {
    // Restore last-viewed position, or fall back to first image.
    const lastFile = loadLastPos();
    let startIdx   = state.filteredIndices[0];
    if (lastFile) {
      const fi = state.files.findIndex(f => f.name === lastFile);
      if (fi >= 0 && state.filteredIndices.indexOf(fi) >= 0) startIdx = fi;
    }
    selectImage(startIdx);
    if (savedCount > 0) showBanner(`Restored ${savedCount} saved rating${savedCount === 1 ? '' : 's'}.`);
  }
}

// ── Filter ───────────────────────────────────────────────────────────────────
function rebuildFilter() {
  state.filteredIndices = state.filter === null
    ? state.files.map((_, i) => i)
    : state.files.map((_, i) => i).filter(i => (state.ratings[state.files[i].name] || 0) === state.filter);
}

function setFilter(stars) {
  state.filter = state.filter === stars ? null : stars;
  rebuildFilter();
  renderStrip();
  updateFilterButtons();
  if (state.filteredIndices.length > 0) selectImage(state.filteredIndices[0]);
  else clearMainPreview();
}

// ── Thumbnail strip ───────────────────────────────────────────────────────────
function renderStrip() {
  const container = document.getElementById('thumb-container');
  thumbObserver.disconnect();
  container.innerHTML = '';
  const thumbW = calcThumbWidth();

  for (const fileIdx of state.filteredIndices) {
    const file   = state.files[fileIdx];
    const rating = state.ratings[file.name] || 0;
    const isActive = fileIdx === state.currentFileIndex;

    const slot = document.createElement('div');
    slot.className = 'thumb-slot' + (isActive ? ' active' : '') +
                     (state.compareSet.has(fileIdx) ? ' compare-selected' : '');
    slot.dataset.fileIndex = fileIdx;
    slot.style.width       = thumbW + 'px';
    slot.setAttribute('role', 'listitem');

    const chk         = document.createElement('input');
    chk.type          = 'checkbox';
    chk.className     = 'thumb-checkbox';
    chk.checked       = state.compareSet.has(fileIdx);
    chk.title         = 'Select for comparison';
    chk.setAttribute('aria-label', 'Compare');
    chk.addEventListener('click', e => {
      e.stopPropagation();
      if (e.shiftKey && state.lastCheckedThumb !== null) {
        const targetState = chk.checked;
        const curPos  = state.filteredIndices.indexOf(fileIdx);
        const lastPos = state.filteredIndices.indexOf(state.lastCheckedThumb);
        if (curPos >= 0 && lastPos >= 0) {
          const [from, to] = [Math.min(curPos, lastPos), Math.max(curPos, lastPos)];
          for (let p = from; p <= to; p++) {
            const idx = state.filteredIndices[p];
            if (idx !== undefined) toggleCompare(idx, targetState);
          }
        } else {
          toggleCompare(fileIdx, chk.checked);
          state.lastCheckedThumb = fileIdx;
        }
      } else {
        toggleCompare(fileIdx, chk.checked);
        state.lastCheckedThumb = fileIdx;
      }
    });

    const ph        = document.createElement('div');
    ph.className    = 'thumb-placeholder';
    ph.textContent  = file.name.replace(/\.[^.]+$/, '');

    const img       = document.createElement('img');
    img.className   = 'thumb-img';
    img.alt         = file.name;
    img.hidden      = true;
    if (state.thumbUrls[fileIdx]) { img.src = state.thumbUrls[fileIdx]; img.hidden = false; ph.remove(); }

    const starsDiv  = document.createElement('div');
    starsDiv.className  = 'thumb-stars';
    starsDiv.innerHTML  = buildStarHTML(rating, fileIdx);
    starsDiv.addEventListener('click', e => {
      const btn = e.target.closest('[data-star]');
      if (!btn) return;
      e.stopPropagation();
      rateImage(parseInt(btn.dataset.fileIndex), parseInt(btn.dataset.star), false);
    });

    slot.appendChild(chk);
    slot.appendChild(ph);
    slot.appendChild(img);
    slot.appendChild(starsDiv);
    slot.addEventListener('click', e => { if (e.target === chk) return; selectImage(fileIdx); });

    container.appendChild(slot);
    thumbObserver.observe(slot);
  }
}

function calcThumbWidth() {
  const strip = document.getElementById('panel-strip');
  return Math.max(70, Math.floor((strip?.clientWidth || 800) / state.stripZoom));
}

function refreshThumbWidths() {
  const w = calcThumbWidth();
  document.querySelectorAll('.thumb-slot').forEach(s => { s.style.width = w + 'px'; });
  // Trigger lazy loading for newly visible slots after resize.
  checkNewlyVisibleSlots();
}

function checkNewlyVisibleSlots() {
  document.querySelectorAll('.thumb-slot').forEach(slot => {
    const idx = parseInt(slot.dataset.fileIndex);
    if (state.thumbUrls[idx]) return;
    const rect = slot.getBoundingClientRect();
    if (rect.right > 0 && rect.left < window.innerWidth) enqueue(idx, 'thumb', 'low');
  });
}

// ── Lazy loading ──────────────────────────────────────────────────────────────
const thumbObserver = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const idx = parseInt(entry.target.dataset.fileIndex);
    if (!state.thumbUrls[idx]) enqueue(idx, 'thumb', 'low');
    thumbObserver.unobserve(entry.target);
  }
}, { rootMargin: '0px 600px 0px 600px', threshold: 0 });

// ── Image selection ───────────────────────────────────────────────────────────
function selectImage(fileIndex) {
  if (fileIndex < 0 || fileIndex >= state.files.length) return;

  document.querySelector('.thumb-slot.active')?.classList.remove('active');
  document.querySelector(`.thumb-slot[data-file-index="${fileIndex}"]`)?.classList.add('active');

  state.currentFileIndex = fileIndex;
  state.previewZoom      = 1.0;
  state.panX             = 0;
  state.panY             = 0;

  // Pre-load full JPEG for current + adjacent images.
  const pos = state.filteredIndices.indexOf(fileIndex);
  [-1, 0, 1, 2].map(d => state.filteredIndices[pos + d]).filter(i => i !== undefined)
    .forEach(i => enqueue(i, 'full', i === fileIndex ? 'high' : 'low'));

  showMainPreviewState(fileIndex);
  scrollThumbIntoView(fileIndex);
  if (state.inFullscreen) { renderFullscreenCarousel(); }
  saveLastPos(state.files[fileIndex]?.name);
}

function navigate(delta) {
  const pos  = state.filteredIndices.indexOf(state.currentFileIndex);
  const next = state.filteredIndices[pos + delta];
  if (next !== undefined) selectImage(next);
}

function showMainPreviewState(fileIndex) {
  const file   = state.files[fileIndex];
  const rating = state.ratings[file.name] || 0;
  document.getElementById('image-filename').textContent = file.name;
  updateMainStars(rating);
  const previewImg = document.getElementById('preview-img');
  if (state.fullUrls[fileIndex]) {
    applyFullPreview(fileIndex);
  } else if (state.thumbUrls[fileIndex]) {
    previewImg.src          = state.thumbUrls[fileIndex];
    previewImg.style.filter = 'blur(1px)';
    previewImg.style.transform = '';
  } else {
    previewImg.src = TRANSPARENT_PX;   // avoid broken-image icon while loading
    previewImg.style.filter = '';
  }
  if (state.infoOpen) refreshInfoPanel();
}

function applyFullPreview(fileIndex) {
  if (fileIndex !== state.currentFileIndex) return;
  const img = document.getElementById('preview-img');
  img.onerror = () => {
    img.onerror = null;
    // Full JPEG wouldn't render — fall back to the thumbnail rather than a broken
    // icon, and surface the real failure to the console.
    if (state.thumbUrls[fileIndex]) {
      img.src = state.thumbUrls[fileIndex];
      img.style.filter = 'blur(1px)';
    } else {
      img.src = TRANSPARENT_PX;
    }
    console.error(`Photo Culler: main preview failed to decode "${state.files[fileIndex]?.name || fileIndex}".`);
  };
  img.src           = state.fullUrls[fileIndex];
  img.style.filter  = '';
  applyZoom();
}

function clearMainPreview() {
  const img = document.getElementById('preview-img');
  img.onerror = null;
  img.src = TRANSPARENT_PX;
  document.getElementById('image-filename').textContent = '';
  updateMainStars(0);
}

// ── Rating + auto-advance ────────────────────────────────────────────────────
// fromKeyboard=true triggers auto-advance to next image after a 110ms pause.
function rateImage(fileIndex, stars, fromKeyboard = false) {
  if (fileIndex < 0 || fileIndex >= state.files.length) return;
  const filename = state.files[fileIndex].name;

  if (state.ratings[filename] === stars) {
    delete state.ratings[filename]; stars = 0;
  } else {
    state.ratings[filename] = stars;
  }
  saveRatings(state.folderKey, state.ratings);

  // Update all star displays for this image.
  if (fileIndex === state.currentFileIndex) {
    updateMainStars(stars);
    if (state.inFullscreen) updateFullscreenRating();
  }
  const slot = document.querySelector(`.thumb-slot[data-file-index="${fileIndex}"]`);
  if (slot) {
    const sd = slot.querySelector('.thumb-stars');
    if (sd) sd.innerHTML = buildStarHTML(stars, fileIndex);
  }
  updateSidebarCounts();

  // Re-filter if a star filter is active and this image no longer qualifies.
  if (state.filter !== null) {
    const qualified = (state.ratings[filename] || 0) === state.filter;
    if (!qualified) {
      const pos = state.filteredIndices.indexOf(fileIndex);
      rebuildFilter();
      renderStrip();
      const next = state.filteredIndices[Math.min(pos, state.filteredIndices.length - 1)];
      if (next !== undefined) selectImage(next); else clearMainPreview();
      return; // skip auto-advance — already moved
    }
  }

  if (fromKeyboard) {
    // Brief pause so the user sees the star light up before advancing.
    setTimeout(() => navigate(1), 110);
  }
}

// ── Zoom ──────────────────────────────────────────────────────────────────────
function adjustZoom(delta) {
  state.previewZoom = Math.max(0.25, Math.min(8, state.previewZoom + delta));
  applyZoom();
}

function getFitDimensions() {
  const img     = document.getElementById('preview-img');
  const wrapper = document.getElementById('preview-wrapper');
  const natW  = img.naturalWidth  || 1;
  const natH  = img.naturalHeight || 1;
  const wrapW = wrapper.clientWidth  || 1;
  const wrapH = wrapper.clientHeight || 1;
  const s = Math.min(wrapW / natW, wrapH / natH);
  return { w: natW * s, h: natH * s, wrapW, wrapH };
}

function clampPan() {
  const { w: fitW, h: fitH, wrapW, wrapH } = getFitDimensions();
  const maxX = Math.max(0, (fitW * state.previewZoom - wrapW) / 2);
  const maxY = Math.max(0, (fitH * state.previewZoom - wrapH) / 2);
  state.panX = Math.max(-maxX, Math.min(maxX, state.panX));
  state.panY = Math.max(-maxY, Math.min(maxY, state.panY));
}

function applyZoom() {
  const img     = document.getElementById('preview-img');
  const wrapper = document.getElementById('preview-wrapper');
  if (state.previewZoom <= 1.0) {
    state.panX = 0;
    state.panY = 0;
    img.style.transform = '';
    wrapper.style.cursor = '';
    updateNavigator();
    return;
  }
  clampPan();
  // translate is in pre-scale (element-local) coords; visual shift = panX (scale cancels out)
  const z = state.previewZoom;
  img.style.transform = `translate(${state.panX / z}px, ${state.panY / z}px) scale(${z})`;
  wrapper.style.cursor = 'grab';
  updateNavigator();
}

function resetZoom() {
  state.previewZoom = 1.0;
  state.panX = 0;
  state.panY = 0;
  applyZoom();
}

function updateNavigator() {
  const nav = document.getElementById('zoom-nav');
  if (!nav) return;
  const img     = document.getElementById('preview-img');
  const wrapper = document.getElementById('preview-wrapper');
  if (state.previewZoom <= 1.0 || !img.naturalWidth || wrapper.hidden || state.inFullscreen) {
    nav.hidden = true;
    return;
  }
  nav.hidden = false;
  const navImg = document.getElementById('zoom-nav-img');
  if (navImg.src !== img.src) {
    navImg.src = img.src;
    navImg.onload = updateNavigator;
  }
  const { w: fitW, h: fitH, wrapW, wrapH } = getFitDimensions();
  const z    = state.previewZoom;
  const navW = nav.clientWidth  || 160;
  const navH = navImg.offsetHeight || (navW * fitH / fitW);
  if (navH < 1) return;

  // Visible region as fractions of the full image [0..1].
  // panX > 0 shifts the image RIGHT → viewport center sees image to the LEFT of center.
  const visW = Math.min(1, wrapW / (fitW * z));
  const visH = Math.min(1, wrapH / (fitH * z));
  const cx   = 0.5 - state.panX / (fitW * z);
  const cy   = 0.5 - state.panY / (fitH * z);

  const box = document.getElementById('zoom-nav-box');
  box.style.left   = Math.max(0, Math.min(navW - 4, (cx - visW / 2) * navW)) + 'px';
  box.style.top    = Math.max(0, Math.min(navH - 4, (cy - visH / 2) * navH)) + 'px';
  box.style.width  = Math.max(4, visW * navW) + 'px';
  box.style.height = Math.max(4, visH * navH) + 'px';
}

// ── Comparison mode ───────────────────────────────────────────────────────────
function updateDeselectBtn() {
  const btn = document.getElementById('btn-deselect-all');
  if (btn) btn.hidden = state.compareSet.size < 2;
}

function deselectAll() {
  const indices = [...state.compareSet];
  state.compareSet.clear();
  state.compareZooms = {};
  indices.forEach(idx => {
    const slot = document.querySelector(`.thumb-slot[data-file-index="${idx}"]`);
    if (slot) {
      slot.classList.remove('compare-selected');
      const chk = slot.querySelector('.thumb-checkbox');
      if (chk) chk.checked = false;
    }
  });
  hideCompareView();
  updateFsComparePanel();
  updateDeselectBtn();
}

function toggleCompare(fileIndex, on) {
  if (on) state.compareSet.add(fileIndex);
  else    state.compareSet.delete(fileIndex);

  // Sync checkbox visual in strip.
  const slot = document.querySelector(`.thumb-slot[data-file-index="${fileIndex}"]`);
  if (slot) {
    slot.classList.toggle('compare-selected', on);
    const chk = slot.querySelector('.thumb-checkbox');
    if (chk) chk.checked = on;
  }

  if (state.compareSet.size >= 2) renderCompareView();
  else                            hideCompareView();
  updateDeselectBtn();
}

function renderCompareView() {
  const view    = document.getElementById('compare-view');
  const wrapper = document.getElementById('preview-wrapper');
  const rating  = document.getElementById('preview-rating');

  view.hidden    = false;
  wrapper.hidden = true;
  rating.hidden  = true;
  view.innerHTML = '';

  for (const fileIdx of state.compareSet) {
    const file   = state.files[fileIdx];
    const r      = state.ratings[file.name] || 0;
    const isMain = fileIdx === state.currentFileIndex;

    const item = document.createElement('div');
    item.className        = 'compare-item' + (isMain ? ' active-compare' : '');
    item.dataset.fileIndex = fileIdx;

    const img    = document.createElement('img');
    img.className = 'compare-img';
    img.alt       = file.name;
    img.src       = state.fullUrls[fileIdx] || state.thumbUrls[fileIdx] || '';
    if (state.compareZooms[fileIdx]) img.style.transform = `scale(${state.compareZooms[fileIdx]})`;
    if (!state.fullUrls[fileIdx]) enqueue(fileIdx, 'full', 'high');
    img.addEventListener('click', () => {
      state.currentFileIndex = fileIdx;
      document.querySelector('.compare-item.active-compare')?.classList.remove('active-compare');
      item.classList.add('active-compare');
      updateMainStars(state.ratings[file.name] || 0);
    });

    const nameEl        = document.createElement('div');
    nameEl.className    = 'compare-name';
    nameEl.textContent  = file.name;

    const starsDiv      = document.createElement('div');
    starsDiv.className  = 'compare-stars';
    starsDiv.innerHTML  = buildStarHTML(r, fileIdx);
    starsDiv.addEventListener('click', e => {
      const btn = e.target.closest('[data-star]');
      if (!btn) return;
      rateImage(parseInt(btn.dataset.fileIndex), parseInt(btn.dataset.star), false);
      starsDiv.innerHTML = buildStarHTML(state.ratings[file.name] || 0, fileIdx);
    });

    const rm      = document.createElement('button');
    rm.className  = 'compare-remove';
    rm.title      = 'Remove from comparison';
    rm.textContent = '✕';
    rm.addEventListener('click', () => toggleCompare(fileIdx, false));

    const zoomControls = document.createElement('div');
    zoomControls.className = 'compare-zoom-controls';
    const zoomIn  = document.createElement('button');
    zoomIn.className = 'compare-zoom-btn';
    zoomIn.textContent = '+';
    zoomIn.title = 'Zoom in';
    zoomIn.addEventListener('click', e => { e.stopPropagation(); adjustCompareZoom(fileIdx, 0.25); });
    const zoomOut = document.createElement('button');
    zoomOut.className = 'compare-zoom-btn';
    zoomOut.textContent = '−';
    zoomOut.title = 'Zoom out';
    zoomOut.addEventListener('click', e => { e.stopPropagation(); adjustCompareZoom(fileIdx, -0.25); });
    zoomControls.appendChild(zoomIn);
    zoomControls.appendChild(zoomOut);

    item.appendChild(rm);
    item.appendChild(img);
    item.appendChild(zoomControls);
    item.appendChild(nameEl);
    item.appendChild(starsDiv);
    view.appendChild(item);
  }
}

function adjustCompareZoom(fileIdx, delta) {
  state.compareZooms[fileIdx] = Math.max(0.5, Math.min(5, (state.compareZooms[fileIdx] || 1.0) + delta));
  const img = document.querySelector(`.compare-item[data-file-index="${fileIdx}"] .compare-img`);
  if (img) img.style.transform = `scale(${state.compareZooms[fileIdx]})`;
}

function hideCompareView() {
  document.getElementById('compare-view').hidden    = true;
  document.getElementById('preview-wrapper').hidden = false;
  document.getElementById('preview-rating').hidden  = false;
}

// ── Info panel ────────────────────────────────────────────────────────────────
function toggleInfoPanel() {
  state.infoOpen = !state.infoOpen;
  document.getElementById('info-panel').hidden = !state.infoOpen;
  document.getElementById('btn-info').classList.toggle('active', state.infoOpen);
  if (state.infoOpen) refreshInfoPanel();
}
function closeInfoPanel() {
  state.infoOpen = false;
  document.getElementById('info-panel').hidden = true;
  document.getElementById('btn-info').classList.remove('active');
}
function refreshInfoPanel() {
  if (state.currentFileIndex < 0) return;
  const file = state.files[state.currentFileIndex];
  const exif = state.exifData[state.currentFileIndex] || {};
  document.getElementById('info-content').innerHTML = buildInfoHTML(file, exif);
  // If full JPEG not yet extracted, request it so EXIF can populate.
  if (!state.fullUrls[state.currentFileIndex]) enqueue(state.currentFileIndex, 'full', 'high');
}

function buildInfoHTML(file, exif) {
  const row = (label, val) => {
    const display = val || null;
    return `<div class="info-row">
      <span class="info-label">${label}</span>
      <span class="info-val${!display ? ' empty' : ''}">${display || '—'}</span>
    </div>`;
  };

  const fmtDate = s => {
    if (!s) return null;
    const [d, t] = s.split(' ');
    const [y, m, day] = (d || '').split(':');
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const mo = months[parseInt(m) - 1] || m;
    return `${mo} ${parseInt(day)}, ${y}  ${t || ''}`.trim();
  };

  const sizeMB   = (file.size / 1024 / 1024).toFixed(1);
  const modified = new Date(file.lastModified).toLocaleDateString('en-US',
    { month: 'short', day: 'numeric', year: 'numeric' });
  const dims     = exif.width && exif.height ? `${exif.width} × ${exif.height} px` : null;

  return `
    <div class="info-topbar">
      <span class="info-filename">${file.name}</span>
      <span class="info-filesize">${sizeMB} MB</span>
    </div>
    <div class="info-section">
      <div class="info-section-header">General</div>
      ${row('Model',     exif.model)}
      ${row('Dimensions',dims)}
      ${row('Created',   fmtDate(exif.dateTime))}
      ${row('Modified',  modified)}
      ${row('Location',  null)}
    </div>
    <div class="info-section">
      <div class="info-section-header">More</div>
      ${row('Device make',   exif.make)}
      ${row('Color space',   exif.colorSpace)}
      ${row('Orientation',   exif.orientation)}
      ${row('Metering mode', exif.metering)}
      ${row('Exposure',      exif.exposure)}
      ${row('Aperture',      exif.aperture)}
      ${row('ISO',           exif.iso)}
      ${row('Focal length',  exif.focalLength)}
      ${row('35mm equiv',    exif.focal35 ? exif.focal35 + 'mm' : null)}
      ${row('Exp. bias',     exif.bias)}
      ${row('Flash',         exif.flash)}
      ${row('White balance', exif.whiteBalance)}
      ${row('Lens',          exif.lensModel)}
      ${row('Exp. program',  exif.expProgram)}
      ${row('Alpha channel', 'No')}
      ${row('Profile',       exif.colorSpace ? 'sRGB IEC61966-2.1' : null)}
    </div>
    <div class="info-section">
      <div class="info-section-header">File</div>
      ${row('Filename', file.name)}
    </div>
    <div class="info-section">
      <div class="info-section-header">Comments</div>
      <textarea class="info-comment" placeholder="Add notes…" rows="3"></textarea>
    </div>
  `;
}

// ── Fullscreen ────────────────────────────────────────────────────────────────
function enterFullscreen() {
  state.inFullscreen = true;
  document.getElementById('fullscreen-overlay').hidden = false;
  renderFullscreenCarousel();
}
function exitFullscreen() {
  state.inFullscreen = false;
  document.getElementById('fullscreen-overlay').hidden = true;
}

// View-only brightness boost. Persists across navigation within the fullscreen
// session so the user can scan a run of dark shots without re-toggling. CSS-only —
// never touches file bytes, EXIF, or what export copies.
function toggleBrighten() {
  state.brighten = !state.brighten;
  applyBrightenState();
}

function applyBrightenState() {
  document.getElementById('fullscreen-carousel').classList.toggle('brighten', state.brighten);
  const btn = document.getElementById('btn-fs-brighten');
  btn.classList.toggle('active', state.brighten);
  btn.setAttribute('aria-pressed', String(state.brighten));
}

function renderFullscreenCarousel() {
  const carousel = document.getElementById('fullscreen-carousel');
  carousel.innerHTML = '';
  const pos = state.filteredIndices.indexOf(state.currentFileIndex);

  for (let d = -2; d <= 2; d++) {
    const idx = state.filteredIndices[pos + d];
    if (idx === undefined) continue;
    const file = state.files[idx];

    const slide = document.createElement('div');
    slide.className         = 'fs-slide';
    slide.dataset.d         = d;
    slide.dataset.fileIndex = idx;

    const img   = document.createElement('img');
    img.src     = state.fullUrls[idx] || state.thumbUrls[idx] || '';
    img.alt     = file.name;
    if (!state.fullUrls[idx]) enqueue(idx, 'full', d === 0 ? 'high' : 'low');

    // Checkbox for comparison selection.
    const chk         = document.createElement('input');
    chk.type          = 'checkbox';
    chk.className     = 'fs-slide-check';
    chk.checked       = state.compareSet.has(idx);
    chk.title         = 'Select for comparison';
    chk.addEventListener('change', e => {
      e.stopPropagation();
      toggleCompare(idx, chk.checked);
      updateFsComparePanel();
    });

    slide.appendChild(img);
    slide.appendChild(chk);
    carousel.appendChild(slide);

    // Click non-current slides to navigate.
    if (d !== 0) {
      slide.addEventListener('click', () => { selectImage(idx); });
    }
  }

  updateFullscreenRating();
  updateFsComparePanel();
  applyBrightenState();
}

function updateFullscreenRating() {
  const rating = state.ratings[state.files[state.currentFileIndex]?.name] || 0;
  document.querySelectorAll('.fs-star').forEach(btn => {
    const v = parseInt(btn.dataset.value);
    btn.textContent = v <= rating ? '★' : '☆';
    btn.classList.toggle('filled', v <= rating);
  });
}

function updateFsComparePanel() {
  const panel  = document.getElementById('fs-compare-panel');
  const images = document.getElementById('fs-compare-images');
  if (state.compareSet.size < 2) { panel.hidden = true; return; }
  panel.hidden  = false;
  images.innerHTML = '';
  for (const idx of state.compareSet) {
    const img     = document.createElement('img');
    img.className = 'fs-compare-thumb';
    img.src       = state.thumbUrls[idx] || '';
    img.alt       = state.files[idx]?.name || '';
    img.title     = state.files[idx]?.name || '';
    images.appendChild(img);
  }
}

// ── Keyboard handler ──────────────────────────────────────────────────────────
document.addEventListener('keydown', e => {
  if (!state.files.length) return;
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

  switch (e.key) {
    case 'ArrowRight': case 'd':
      e.preventDefault(); navigate(+1); break;
    case 'ArrowLeft': case 'a':
      e.preventDefault(); navigate(-1); break;
    case '1': case '2': case '3': case '4': case '5':
      if (state.currentFileIndex >= 0) rateImage(state.currentFileIndex, parseInt(e.key), true);
      break;
    case '+': case '=': adjustZoom(0.25);  break;
    case '-': case '_': adjustZoom(-0.25); break;
    case '0':           resetZoom();       break;
    case 'i': case 'I': if (!state.inFullscreen) toggleInfoPanel(); break;
    case 'b': case 'B': if (state.inFullscreen) toggleBrighten(); break;
    case 'f': case 'F':
    case ' ':
      e.preventDefault();
      if (state.inFullscreen) exitFullscreen(); else enterFullscreen();
      break;
    case 'Escape': exitFullscreen(); closeInfoPanel(); break;
  }
});

// ── Preview drag-to-pan ───────────────────────────────────────────────────────
function initPreviewPan() {
  const wrapper = document.getElementById('preview-wrapper');
  let active = false, startX, startY, startPanX, startPanY;

  wrapper.addEventListener('mousedown', e => {
    if (state.previewZoom <= 1.0 || e.button !== 0) return;
    active = true;
    startX = e.clientX; startY = e.clientY;
    startPanX = state.panX; startPanY = state.panY;
    wrapper.style.cursor = 'grabbing';
    document.getElementById('preview-img').style.transition = 'none';
    e.preventDefault();
  });

  document.addEventListener('mousemove', e => {
    if (!active) return;
    state.panX = startPanX + (e.clientX - startX);
    state.panY = startPanY + (e.clientY - startY);
    applyZoom();
  });

  document.addEventListener('mouseup', () => {
    if (!active) return;
    active = false;
    wrapper.style.cursor = state.previewZoom > 1.0 ? 'grab' : '';
    document.getElementById('preview-img').style.transition = '';
  });

  window.addEventListener('resize', () => { if (state.previewZoom > 1.0) applyZoom(); });
}

// ── Zoom-navigator drag ───────────────────────────────────────────────────────
function initNavDrag() {
  const nav = document.getElementById('zoom-nav');
  const box = document.getElementById('zoom-nav-box');

  // Drag the viewport box to pan the main view
  box.addEventListener('mousedown', e => {
    e.stopPropagation();
    e.preventDefault();
    const startX    = e.clientX,   startY    = e.clientY;
    const startPanX = state.panX,  startPanY = state.panY;

    const onMove = ev => {
      const { w: fitW, h: fitH } = getFitDimensions();
      const navW = nav.clientWidth  || 160;
      const navH = document.getElementById('zoom-nav-img').offsetHeight || (navW * fitH / fitW);
      state.panX = startPanX - (ev.clientX - startX) * fitW * state.previewZoom / navW;
      state.panY = startPanY - (ev.clientY - startY) * fitH * state.previewZoom / navH;
      applyZoom();
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup',   onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup',   onUp);
  });

  // Click anywhere on the navigator to jump the viewport to that point
  nav.addEventListener('click', e => {
    if (e.target === box) return;
    const rect  = nav.getBoundingClientRect();
    const navW  = nav.clientWidth  || 160;
    const navH  = document.getElementById('zoom-nav-img').offsetHeight || navW;
    const fracX = (e.clientX - rect.left)  / navW;
    const fracY = (e.clientY - rect.top)   / navH;
    const { w: fitW, h: fitH } = getFitDimensions();
    // to center image fraction (fracX, fracY) in the viewport: panX = (0.5 - fracX) * fitW * z
    state.panX = (0.5 - fracX) * fitW * state.previewZoom;
    state.panY = (0.5 - fracY) * fitH * state.previewZoom;
    applyZoom();
  });
}

// ── Strip zoom slider ─────────────────────────────────────────────────────────
function initStripZoom() {
  const slider = document.getElementById('strip-zoom');
  const label  = document.getElementById('strip-zoom-label');
  slider.value = state.stripZoom;
  slider.addEventListener('input', () => {
    state.stripZoom    = parseInt(slider.value);
    label.textContent  = `${state.stripZoom} images`;
    refreshThumbWidths();
  });
}

// ── Sidebar counts + mini-strips ─────────────────────────────────────────────
function updateSidebarCounts() {
  const counts = { 1:0, 2:0, 3:0, 4:0, 5:0 };
  for (const r of Object.values(state.ratings)) if (counts[r] !== undefined) counts[r]++;
  for (let s = 1; s <= 5; s++) {
    const el = document.getElementById(`count-${s}`);
    if (el) el.textContent = `[${counts[s]}]`;
  }
  // Mini-strip thumbnails.
  for (let s = 1; s <= 5; s++) {
    const strip = document.getElementById(`mini-strip-${s}`);
    if (!strip) continue;
    strip.innerHTML = '';
    const indices = state.files
      .map((f, i) => i)
      .filter(i => (state.ratings[state.files[i].name] || 0) === s)
      .slice(0, 6);
    for (const i of indices) {
      const img = document.createElement('img');
      img.className = 'mini-thumb';
      img.alt       = state.files[i].name;
      if (state.thumbUrls[i]) {
        img.src = state.thumbUrls[i];
      } else {
        img.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
        img.dataset.fileIndex = i;
        img.classList.add('mini-pending');
      }
      img.addEventListener('click', () => selectImage(i));
      strip.appendChild(img);
    }
  }
}

function updateFilterButtons() {
  document.querySelectorAll('.star-filter-btn').forEach(btn => {
    btn.classList.toggle('active', state.filter === parseInt(btn.dataset.stars));
  });
}

// ── UI helpers ────────────────────────────────────────────────────────────────
function buildStarHTML(rating, fileIndex) {
  return [1,2,3,4,5].map(n =>
    `<span class="star${n <= rating ? ' filled' : ''}" data-star="${n}" data-file-index="${fileIndex}">${n <= rating ? '★' : '☆'}</span>`
  ).join('');
}

function updateMainStars(rating) {
  document.querySelectorAll('#preview-rating .star-btn').forEach(btn => {
    const v = parseInt(btn.dataset.value);
    btn.textContent = v <= rating ? '★' : '☆';
    btn.classList.toggle('filled', v <= rating);
    if (v === rating) { btn.classList.add('just-rated'); btn.addEventListener('animationend', () => btn.classList.remove('just-rated'), { once: true }); }
  });
}

function showCullingUI() {
  document.getElementById('drop-zone').hidden         = true;
  document.getElementById('preview-container').hidden = false;
  document.getElementById('btn-output-method').disabled = false;
  document.getElementById('btn-start-culling').disabled = false;
}

function scrollThumbIntoView(fileIndex) {
  const slot = document.querySelector(`.thumb-slot[data-file-index="${fileIndex}"]`);
  slot?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
}

function showBanner(msg) {
  const b = document.getElementById('status-banner');
  b.textContent = msg;
  b.hidden = false;
  setTimeout(() => { b.hidden = true; }, 4000);
}

// ── LocalStorage ──────────────────────────────────────────────────────────────
function loadRatings(key) {
  try { return JSON.parse(localStorage.getItem(key) || '{}'); } catch { return {}; }
}
function saveRatings(key, ratings) {
  try { localStorage.setItem(key, JSON.stringify(ratings)); } catch(e) { console.warn('localStorage:', e); }
}
function saveLastPos(filename) {
  if (!state.folderKey || !filename) return;
  try { localStorage.setItem(state.folderKey + ':pos', filename); } catch {}
}
function loadLastPos() {
  try { return localStorage.getItem(state.folderKey + ':pos'); } catch { return null; }
}
function clearProgress() {
  if (!state.files.length) { showBanner('Open a folder first.'); return; }
  if (!confirm('Clear all saved ratings for this folder?')) return;
  localStorage.removeItem(state.folderKey);
  localStorage.removeItem(state.folderKey + ':pos');
  state.ratings = {};
  rebuildFilter();
  renderStrip();
  updateSidebarCounts();
  if (state.currentFileIndex >= 0) updateMainStars(0);
}

// ── First-run notice ──────────────────────────────────────────────────────────
const NOTICE_KEY = 'photo-culler:notice:v1';

function initFirstRunNotice() {
  try { if (localStorage.getItem(NOTICE_KEY)) return; } catch {}
  const modal = document.getElementById('first-run-modal');
  modal.hidden = false;
  document.getElementById('btn-first-run-accept').addEventListener('click', () => {
    try { localStorage.setItem(NOTICE_KEY, '1'); } catch {}
    modal.hidden = true;
  }, { once: true });
}

// ── Output modal ─────────────────────────────────────────────────────────────
function showOutputModal() {
  if (!state.files.length) { showBanner('Open a folder first.'); return; }
  buildExportButtons();
  updateExportCount();
  updateRenamePreview();
  document.getElementById('export-progress-area').hidden = true;
  document.getElementById('export-result-area').hidden   = true;
  document.getElementById('output-modal').hidden         = false;
}

function hideOutputModal() {
  document.getElementById('output-modal').hidden = true;
}

function getKeeperFiles(minStars) {
  return state.files.filter(f => (state.ratings[f.name] || 0) >= minStars);
}

function getExportMinStars() {
  return parseInt(document.getElementById('export-min-stars').value);
}

function updateExportCount() {
  const n = getKeeperFiles(getExportMinStars()).length;
  document.getElementById('export-count-label').textContent =
    n === 0 ? 'no photos match' : `${n} photo${n === 1 ? '' : 's'}`;
}

function buildExportButtons() {
  const container = document.getElementById('export-buttons');
  container.innerHTML = '';
  const hasFsapi = 'showDirectoryPicker' in window;

  if (hasFsapi) {
    addExportBtn(container, 'Copy to Selects Folder',
      'Copies original photo files to a "Selects" subfolder you choose — originals untouched',
      true, () => runExportCopy());
  }

  addExportBtn(container, 'Download as ZIP',
    hasFsapi
      ? 'Bundles selected photo files — use folder copy above for large exports'
      : 'Bundles selected photo files into a single .zip (warn: large selections = large files)',
    false, () => runExportZip());

  addExportBtn(container, 'Download filename list (.txt)',
    'A text file listing every selected filename — instant, any browser, any size',
    false, () => runExportFilenameList());

  addExportBtn(container, 'Copy filenames to clipboard',
    'One-click — paste the list anywhere',
    false, () => runExportClipboard());
}

function addExportBtn(container, label, desc, primary, handler) {
  const btn = document.createElement('button');
  btn.className = 'export-btn' + (primary ? ' export-btn-primary' : '');
  btn.innerHTML = `<span class="export-btn-label">${label}</span><span class="export-btn-desc">${desc}</span>`;
  btn.addEventListener('click', handler);
  container.appendChild(btn);
}

function getRenameMode() {
  return document.querySelector('input[name="rename-mode"]:checked')?.value || 'none';
}

function getRenamePrefix() {
  return document.getElementById('rename-prefix').value.trim();
}

function buildOutputFilename(file, mode, prefix, seq, rating) {
  if (mode === 'stars') return `${rating}star_${file.name}`;
  if (mode === 'sequence') {
    const num = String(seq).padStart(3, '0');
    return prefix ? `${prefix}_${num}_${file.name}` : `${num}_${file.name}`;
  }
  return file.name;
}

function updateRenamePreview() {
  const mode   = getRenameMode();
  const prefix = getRenamePrefix();
  const el     = document.getElementById('rename-seq-preview');
  const input  = document.getElementById('rename-prefix');
  if (!el || !input) return;
  const isSeq   = mode === 'sequence';
  input.disabled = !isSeq;
  input.style.opacity = isSeq ? '1' : '0.35';
  el.textContent = isSeq
    ? (prefix ? `→ ${prefix}_001_DSCF1234.RAF` : '→ 001_DSCF1234.RAF')
    : '';
}

// ── FSAPI folder copy ─────────────────────────────────────────────────────────
async function runExportCopy() {
  const files = getKeeperFiles(getExportMinStars());
  if (!files.length) { showExportResult('No photos match the selected filter.', 'err'); return; }

  let outDir;
  try {
    outDir = await window.showDirectoryPicker({ mode: 'readwrite', startIn: 'pictures' });
  } catch (e) {
    if (e.name !== 'AbortError') showExportResult('Could not open output folder.', 'err');
    return;
  }

  let selectsDir;
  try {
    selectsDir = await outDir.getDirectoryHandle('Selects', { create: true });
  } catch {
    showExportResult('Could not create Selects folder — check folder permissions.', 'err');
    return;
  }

  const mode   = getRenameMode();
  const prefix = getRenamePrefix();
  showExportProgressUI(0, files.length, 'Starting…');
  setExportBtnsDisabled(true);

  let copied = 0, failed = 0;
  for (let i = 0; i < files.length; i++) {
    const file     = files[i];
    const rating   = state.ratings[file.name] || 0;
    const rawName  = buildOutputFilename(file, mode, prefix, i + 1, rating);
    const safeName = await resolveCollision(selectsDir, rawName);

    try {
      const fh       = await selectsDir.getFileHandle(safeName, { create: true });
      const writable = await fh.createWritable();
      await writable.write(file);
      await writable.close();

      // Verify by size
      const written = await (await selectsDir.getFileHandle(safeName)).getFile();
      if (written.size !== file.size) throw new Error('size mismatch');
      copied++;
    } catch (e) {
      failed++;
      console.warn('Copy failed:', file.name, e);
    }

    showExportProgressUI(i + 1, files.length, `Copying ${i + 1} / ${files.length}…`);
    if (i % 4 === 3) await new Promise(r => setTimeout(r, 0)); // yield to UI
  }

  setExportBtnsDisabled(false);
  hideExportProgress();
  const msg = failed
    ? `Copied ${copied} of ${files.length} files to Selects folder. ${failed} failed — check console.`
    : `✓ ${copied} file${copied === 1 ? '' : 's'} copied to Selects folder.`;
  showExportResult(msg, failed ? 'err' : '');
}

async function resolveCollision(dir, name) {
  try {
    await dir.getFileHandle(name);
    // File exists — find an available name
    const dot  = name.lastIndexOf('.');
    const base = dot >= 0 ? name.slice(0, dot) : name;
    const ext  = dot >= 0 ? name.slice(dot) : '';
    for (let n = 1; n <= 9999; n++) {
      const candidate = `${base}_${n}${ext}`;
      try { await dir.getFileHandle(candidate); }
      catch { return candidate; }
    }
    return `${base}_${Date.now()}${ext}`;
  } catch {
    return name; // doesn't exist yet
  }
}

// ── Filename list download ────────────────────────────────────────────────────
function runExportFilenameList() {
  const files = getKeeperFiles(getExportMinStars());
  if (!files.length) { showExportResult('No photos match the selected filter.', 'err'); return; }

  const lines = files.map((f, i) => {
    const r = state.ratings[f.name] || 0;
    return `${String(i + 1).padStart(4)} [${'★'.repeat(r)}${'☆'.repeat(5 - r)}]  ${f.name}`;
  });
  const blob = new Blob([lines.join('\n')], { type: 'text/plain' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href = url; a.download = 'Photo-Selects.txt';
  a.click();
  URL.revokeObjectURL(url);
  showExportResult(`✓ Downloaded list of ${files.length} filenames.`);
}

// ── Clipboard copy ────────────────────────────────────────────────────────────
async function runExportClipboard() {
  const files = getKeeperFiles(getExportMinStars());
  if (!files.length) { showExportResult('No photos match the selected filter.', 'err'); return; }

  const text = files.map(f => f.name).join('\n');
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Fallback for browsers without clipboard API
    const ta = Object.assign(document.createElement('textarea'),
      { value: text, style: 'position:fixed;opacity:0' });
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
  showExportResult(`✓ ${files.length} filename${files.length === 1 ? '' : 's'} copied to clipboard.`);
}

// ── ZIP download ──────────────────────────────────────────────────────────────
async function runExportZip() {
  const files = getKeeperFiles(getExportMinStars());
  if (!files.length) { showExportResult('No photos match the selected filter.', 'err'); return; }

  const totalBytes = files.reduce((s, f) => s + f.size, 0);
  const totalMB    = totalBytes / 1048576;
  const sizeStr    = totalMB >= 1024
    ? (totalMB / 1024).toFixed(1) + ' GB'
    : Math.round(totalMB) + ' MB';

  if (totalMB > 500) {
    const msg = `Warning: ${files.length} files = ~${sizeStr}.\n\n`
      + `A ZIP this large may exhaust browser memory and cause the tab to crash.\n\n`
      + `For large exports, use Chrome or Edge and choose "Copy to Selects Folder" instead.\n\n`
      + `Proceed anyway?`;
    if (!confirm(msg)) return;
  } else if (totalMB > 100) {
    if (!confirm(`Create a ~${sizeStr} ZIP with ${files.length} photos?`)) return;
  }

  const mode   = getRenameMode();
  const prefix = getRenamePrefix();
  const named  = files.map((f, i) => ({
    file: f,
    name: buildOutputFilename(f, mode, prefix, i + 1, state.ratings[f.name] || 0),
  }));

  showExportProgressUI(0, files.length, 'Reading files…');
  setExportBtnsDisabled(true);

  try {
    const zipData = await buildStoreZip(named, (done, total) =>
      showExportProgressUI(done, total, `Packaging ${done} / ${total}…`));

    const blob = new Blob([zipData], { type: 'application/zip' });
    const url  = URL.createObjectURL(blob);
    const a    = Object.assign(document.createElement('a'),
      { href: url, download: 'Photo-Selects.zip' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);

    hideExportProgress();
    showExportResult(`✓ ZIP with ${files.length} files downloaded (~${sizeStr}).`);
  } catch (e) {
    hideExportProgress();
    showExportResult(`ZIP failed: ${e.message}`, 'err');
  } finally {
    setExportBtnsDisabled(false);
  }
}

// ── Pure-JS STORE ZIP builder (no compression — correct for pre-compressed RAW) ──
const _CRC32 = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c;
  }
  return t;
})();

function _crc(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = _CRC32[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function _w16(b, o, v) { b[o] = v & 0xFF; b[o+1] = (v >> 8) & 0xFF; }
function _w32(b, o, v) {
  b[o] = v & 0xFF; b[o+1] = (v >> 8) & 0xFF;
  b[o+2] = (v >> 16) & 0xFF; b[o+3] = (v >>> 24) & 0xFF;
}

async function buildStoreZip(namedFiles, progressCb) {
  const enc    = new TextEncoder();
  const chunks = [];
  const cdir   = [];
  let offset   = 0;

  for (let i = 0; i < namedFiles.length; i++) {
    const { file, name } = namedFiles[i];
    const data    = new Uint8Array(await file.arrayBuffer());
    const crc     = _crc(data);
    const nb      = enc.encode(name);
    const d       = new Date(file.lastModified);
    const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);

    // Local file header (30 + filename)
    const lh = new Uint8Array(30 + nb.length);
    _w32(lh,  0, 0x04034b50); _w16(lh,  4, 20);
    _w16(lh,  6, 0);          _w16(lh,  8, 0); // STORE
    _w16(lh, 10, dosTime);    _w16(lh, 12, dosDate);
    _w32(lh, 14, crc);        _w32(lh, 18, data.length);
    _w32(lh, 22, data.length); _w16(lh, 26, nb.length);
    _w16(lh, 28, 0); lh.set(nb, 30);

    cdir.push({ nb, crc, size: data.length, offset, dosDate, dosTime });
    chunks.push(lh, data);
    offset += lh.length + data.length;

    progressCb?.(i + 1, namedFiles.length);
    if (i % 4 === 3) await new Promise(r => setTimeout(r, 0)); // yield
  }

  // Central directory
  const cdStart = offset;
  for (const e of cdir) {
    const cd = new Uint8Array(46 + e.nb.length);
    _w32(cd,  0, 0x02014b50); _w16(cd,  4, 20); _w16(cd,  6, 20);
    _w16(cd,  8, 0);           _w16(cd, 10, 0);  // STORE
    _w16(cd, 12, e.dosTime);   _w16(cd, 14, e.dosDate);
    _w32(cd, 16, e.crc);       _w32(cd, 20, e.size); _w32(cd, 24, e.size);
    _w16(cd, 28, e.nb.length); _w16(cd, 30, 0); _w16(cd, 32, 0);
    _w16(cd, 34, 0);           _w16(cd, 36, 0); _w32(cd, 38, 0);
    _w32(cd, 42, e.offset);    cd.set(e.nb, 46);
    chunks.push(cd);
    offset += cd.length;
  }

  // End of central directory
  const eocd = new Uint8Array(22);
  _w32(eocd,  0, 0x06054b50); _w16(eocd,  4, 0); _w16(eocd, 6, 0);
  _w16(eocd,  8, cdir.length); _w16(eocd, 10, cdir.length);
  _w32(eocd, 12, offset - cdStart); _w32(eocd, 16, cdStart);
  _w16(eocd, 20, 0);
  chunks.push(eocd);

  // Flatten all chunks into one buffer
  const total  = chunks.reduce((s, c) => s + c.length, 0);
  const result = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { result.set(c, pos); pos += c.length; }
  return result;
}

// ── Export UI helpers ─────────────────────────────────────────────────────────
function showExportProgressUI(done, total, label) {
  const area = document.getElementById('export-progress-area');
  area.hidden = false;
  document.getElementById('export-result-area').hidden = true;
  const pct = total > 0 ? Math.round(done / total * 100) : 0;
  document.getElementById('export-bar').style.width        = pct + '%';
  document.getElementById('export-bar-label').textContent  = label;
}

function hideExportProgress() {
  document.getElementById('export-progress-area').hidden = true;
}

function showExportResult(msg, cls = '') {
  const el = document.getElementById('export-result-area');
  el.textContent = msg;
  el.className   = 'export-result' + (cls ? ' ' + cls : '');
  el.hidden      = false;
}

function setExportBtnsDisabled(disabled) {
  document.querySelectorAll('#export-buttons .export-btn').forEach(b => b.disabled = disabled);
}

// ── Boot ──────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  initWorkers();
  initStripZoom();
  initPreviewPan();
  initNavDrag();
  initFirstRunNotice();

  const instrPanel = document.getElementById('instructions-panel');
  const expandHint = instrPanel.querySelector('.expand-hint');
  instrPanel.addEventListener('toggle', () => {
    expandHint.textContent = instrPanel.open ? '(click to collapse)' : '(click to expand)';
  });

  document.getElementById('btn-zoom-in') .addEventListener('click', () => adjustZoom(0.25));
  document.getElementById('btn-zoom-out').addEventListener('click', () => adjustZoom(-0.25));

  document.getElementById('btn-deselect-all') .addEventListener('click', deselectAll);
  document.getElementById('btn-select-folder').addEventListener('click', openFolder);
  document.getElementById('btn-pick-folder')  .addEventListener('click', openFolder);
  document.getElementById('btn-output-method').addEventListener('click', showOutputModal);

  // Output modal controls
  document.getElementById('btn-output-close').addEventListener('click', hideOutputModal);
  document.getElementById('btn-output-done') .addEventListener('click', hideOutputModal);
  document.getElementById('output-modal').addEventListener('click', e => {
    if (e.target === document.getElementById('output-modal')) hideOutputModal();
  });
  document.getElementById('export-min-stars').addEventListener('change', updateExportCount);
  document.querySelectorAll('input[name="rename-mode"]').forEach(r =>
    r.addEventListener('change', updateRenamePreview));
  document.getElementById('rename-prefix').addEventListener('input', updateRenamePreview);
  document.getElementById('btn-start-culling').addEventListener('click', () => {
    if (state.currentFileIndex >= 0) document.getElementById('panel-main').focus();
  });

  // Main-panel star rating clicks.
  document.querySelectorAll('#preview-rating .star-btn').forEach(btn =>
    btn.addEventListener('click', () => {
      if (state.currentFileIndex >= 0) rateImage(state.currentFileIndex, parseInt(btn.dataset.value), false);
    })
  );

  // Info + fullscreen buttons.
  document.getElementById('btn-info')           .addEventListener('click', toggleInfoPanel);
  document.getElementById('btn-fullscreen')     .addEventListener('click', enterFullscreen);
  document.getElementById('btn-exit-fullscreen').addEventListener('click', exitFullscreen);
  document.getElementById('btn-fs-brighten')     .addEventListener('click', toggleBrighten);
  document.getElementById('btn-fs-prev')        .addEventListener('click', () => { navigate(-1); });
  document.getElementById('btn-fs-next')        .addEventListener('click', () => { navigate(+1); });

  // Fullscreen star clicks.
  document.querySelectorAll('.fs-star').forEach(btn =>
    btn.addEventListener('click', () => {
      if (state.currentFileIndex >= 0) {
        rateImage(state.currentFileIndex, parseInt(btn.dataset.value), true);
      }
    })
  );

  // Comparison View Panel click → exit fullscreen and show comparison.
  document.getElementById('fs-compare-panel').addEventListener('click', () => {
    exitFullscreen();
    if (state.compareSet.size >= 2) renderCompareView();
  });

  // Clear progress.
  document.getElementById('btn-clear-progress').addEventListener('click', clearProgress);

  // Star filter sidebar.
  document.querySelectorAll('.star-filter-btn').forEach(btn =>
    btn.addEventListener('click', () => setFilter(parseInt(btn.dataset.stars)))
  );

  // Drag-drop.
  const dropTargets = [document.getElementById('drop-zone'), document.getElementById('panel-main')];
  dropTargets.forEach(el => {
    el.addEventListener('dragover',  e => { e.preventDefault(); document.getElementById('drop-zone').classList.add('drag-over'); });
    el.addEventListener('dragleave', ()  => document.getElementById('drop-zone').classList.remove('drag-over'));
    el.addEventListener('drop',      handleDrop);
  });

  window.addEventListener('resize', refreshThumbWidths);
});
