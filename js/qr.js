// Pure client-side QR code generator (ISO/IEC 18004, byte mode, EC level M,
// versions 1–10) + camera/image QR decoder (native BarcodeDetector with
// lazy-loaded jsQR fallback). No app state lives here.

const SVG_NS = "http://www.w3.org/2000/svg";

// Version 1..10 table for Error Correction Level M:
// [ecCodewordsPerBlock, [group1Blocks, group1DataCols], [group2Blocks, group2DataCols]]
const VERSION_TABLE_M = [
  null,
  [10, [1, 16]],
  [16, [1, 28]],
  [26, [1, 44]],
  [18, [2, 32]],
  [24, [2, 43]],
  [16, [4, 27]],
  [18, [4, 31]],
  [22, [2, 38], [2, 39]],
  [22, [3, 36], [2, 37]],
  [26, [4, 43], [1, 44]],
];

const ALIGNMENT_CENTERS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// GF(256) log/exp tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const lead = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (lead !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], lead);
      }
    }
  }
  return rem;
}

function totalDataCodewords(version) {
  const entry = VERSION_TABLE_M[version];
  let sum = entry[1][0] * entry[1][1];
  if (entry[2]) sum += entry[2][0] * entry[2][1];
  return sum;
}

function pickVersion(byteLength) {
  for (let v = 1; v <= 10; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const capacityBits = totalDataCodewords(v) * 8;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= capacityBits) return v;
  }
  throw new Error("QR payload too long (max ~213 bytes)");
}

function buildDataCodewords(bytes, version) {
  const capacityBytes = totalDataCodewords(version);
  const capacityBits = capacityBytes * 8;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Byte mode indicator (0100) + character count
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);

  // Terminator (up to 4 zero bits) + pad to byte boundary
  const term = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(capacityBytes);
  const writtenBytes = bits.length / 8;
  for (let i = 0; i < writtenBytes; i++) {
    let b = 0;
    for (let bit = 0; bit < 8; bit++) b = (b << 1) | bits[i * 8 + bit];
    out[i] = b;
  }
  // Alternating pad codewords 0xEC, 0x11
  const pads = [0xec, 0x11];
  for (let i = writtenBytes; i < capacityBytes; i++) {
    out[i] = pads[(i - writtenBytes) & 1];
  }
  return out;
}

function interleaveCodewords(dataCodewords, version) {
  const entry = VERSION_TABLE_M[version];
  const ecLen = entry[0];
  const groups = [entry[1]];
  if (entry[2]) groups.push(entry[2]);

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  let maxDataLen = 0;

  for (const [blockCount, dataLen] of groups) {
    if (dataLen > maxDataLen) maxDataLen = dataLen;
    for (let b = 0; b < blockCount; b++) {
      const slice = dataCodewords.subarray(offset, offset + dataLen);
      offset += dataLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, ecLen));
    }
  }

  const out = [];
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (const blk of ecBlocks) out.push(blk[i]);
  }
  return out;
}

function placeFinderPattern(modules, isFunc, size, top, left) {
  for (let dy = -1; dy <= 7; dy++) {
    for (let dx = -1; dx <= 7; dx++) {
      const r = top + dy;
      const c = left + dx;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuter = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6;
      const onRing = dy === 0 || dy === 6 || dx === 0 || dx === 6;
      const inCenter = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4;
      modules[r][c] = inOuter && (onRing || inCenter) ? 1 : 0;
      isFunc[r][c] = true;
    }
  }
}

function placeAlignmentPattern(modules, isFunc, centerRow, centerCol) {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const dist = Math.max(Math.abs(dy), Math.abs(dx));
      modules[centerRow + dy][centerCol + dx] = dist !== 1 ? 1 : 0;
      isFunc[centerRow + dy][centerCol + dx] = true;
    }
  }
}

function drawFormatBits(modules, isFunc, size, mask) {
  // Level M = 00 in QR format indicator
  const data = (0b00 << 3) | mask;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
  }
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i) => (bits >>> i) & 1;

  // Copy 1 around top-left finder
  for (let i = 0; i <= 5; i++) { modules[i][8] = bit(i); isFunc[i][8] = true; }
  modules[7][8] = bit(6); isFunc[7][8] = true;
  modules[8][8] = bit(7); isFunc[8][8] = true;
  modules[8][7] = bit(8); isFunc[8][7] = true;
  for (let i = 9; i <= 14; i++) {
    const c = 14 - i;
    modules[8][c] = bit(i);
    isFunc[8][c] = true;
  }

  // Copy 2 split across top-right and bottom-left
  for (let i = 0; i <= 7; i++) {
    const c = size - 1 - i;
    modules[8][c] = bit(i);
    isFunc[8][c] = true;
  }
  for (let i = 8; i <= 14; i++) {
    const r = size - 15 + i;
    modules[r][8] = bit(i);
    isFunc[r][8] = true;
  }
  // Always-dark module
  modules[size - 8][8] = 1;
  isFunc[size - 8][8] = true;
}

function drawVersionBits(modules, isFunc, size, version) {
  if (version < 7) return;
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if ((rem >>> (i + 12)) & 1) rem ^= 0x1f25 << i;
  }
  const bits = (version << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const b = (bits >>> i) & 1;
    const a = size - 11 + (i % 3);
    const c = Math.floor(i / 3);
    modules[a][c] = b; isFunc[a][c] = true;
    modules[c][a] = b; isFunc[c][a] = true;
  }
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function scorePenalty(modules, size) {
  let penalty = 0;

  // Rule 1: runs of 5+ identical modules in rows and columns
  const scoreLine = (getAt) => {
    let runColor = getAt(0);
    let runLen = 1;
    for (let i = 1; i < size; i++) {
      const v = getAt(i);
      if (v === runColor) {
        runLen++;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = v;
        runLen = 1;
      }
    }
  };
  for (let r = 0; r < size; r++) scoreLine((c) => modules[r][c]);
  for (let c = 0; c < size; c++) scoreLine((r) => modules[r][c]);

  // Rule 2: 2x2 blocks of identical color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns preceded or followed by 4 light modules
  const matchFinderLike = (getAt) => {
    for (let i = 0; i <= size - 11; i++) {
      const p1 =
        getAt(i) === 1 && getAt(i + 1) === 0 && getAt(i + 2) === 1 &&
        getAt(i + 3) === 1 && getAt(i + 4) === 1 && getAt(i + 5) === 0 &&
        getAt(i + 6) === 1 && getAt(i + 7) === 0 && getAt(i + 8) === 0 &&
        getAt(i + 9) === 0 && getAt(i + 10) === 0;
      const p2 =
        getAt(i) === 0 && getAt(i + 1) === 0 && getAt(i + 2) === 0 &&
        getAt(i + 3) === 0 && getAt(i + 4) === 1 && getAt(i + 5) === 0 &&
        getAt(i + 6) === 1 && getAt(i + 7) === 1 && getAt(i + 8) === 1 &&
        getAt(i + 9) === 0 && getAt(i + 10) === 1;
      if (p1 || p2) penalty += 40;
    }
  };
  for (let r = 0; r < size; r++) matchFinderLike((c) => modules[r][c]);
  for (let c = 0; c < size; c++) matchFinderLike((r) => modules[r][c]);

  // Rule 4: balance of dark vs light modules
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) dark += modules[r][c];
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  if (k > 0) penalty += k * 10;

  return penalty;
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  const version = pickVersion(bytes.length);
  const size = 17 + version * 4;

  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));

  // Finder patterns
  placeFinderPattern(modules, isFunc, size, 0, 0);
  placeFinderPattern(modules, isFunc, size, 0, size - 7);
  placeFinderPattern(modules, isFunc, size, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const v = i % 2 === 0 ? 1 : 0;
    modules[6][i] = v; isFunc[6][i] = true;
    modules[i][6] = v; isFunc[i][6] = true;
  }

  // Alignment patterns (skip the three finder corners)
  const centers = ALIGNMENT_CENTERS[version];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) continue;
      placeAlignmentPattern(modules, isFunc, centers[i], centers[j]);
    }
  }

  // Reserve format & version areas before zigzag placement
  drawFormatBits(modules, isFunc, size, 0);
  drawVersionBits(modules, isFunc, size, version);

  // Encode & interleave data + EC codewords
  const dataCodewords = buildDataCodewords(bytes, version);
  const allCodewords = interleaveCodewords(dataCodewords, version);

  // Zigzag placement from bottom-right
  let bitIdx = 0;
  const totalBits = allCodewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip vertical timing column
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (allCodewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        modules[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Try all 8 masks and keep the lowest penalty
  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestMatrix = null;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row) => new Uint8Array(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskBit(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    drawFormatBits(candidate, isFunc, size, mask);
    const p = scorePenalty(candidate, size);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestMask = mask;
      bestMatrix = candidate;
    }
  }

  return { size, version, mask: bestMask, modules: bestMatrix };
}

export function buildRoomJoinUrl(roomCode, loc = window.location) {
  const clean = String(roomCode || "").trim().toUpperCase();
  const base = loc.origin + loc.pathname;
  return `${base}?room=${encodeURIComponent(clean)}`;
}

export function renderQrSvg(text, opts = {}) {
  const quiet = opts.quiet ?? 4;
  const darkColor = opts.darkColor || "#1b1336";
  const lightColor = opts.lightColor || "#ffffff";
  const { size, modules } = encodeQrMatrix(text);
  const total = size + quiet * 2;

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${total} ${total}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", opts.label || "Classroom join QR code");
  svg.setAttribute("shape-rendering", "crispEdges");

  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", String(total));
  bg.setAttribute("height", String(total));
  bg.setAttribute("fill", lightColor);
  svg.append(bg);

  // Single compound path keeps the DOM tiny and avoids sub-pixel seams
  let d = "";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        d += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", darkColor);
  svg.append(path);

  return svg;
}

export function renderQrPngDataUrl(text, opts = {}) {
  const quiet = opts.quiet ?? 4;
  const scale = opts.scale ?? 12;
  const darkColor = opts.darkColor || "#1b1336";
  const lightColor = opts.lightColor || "#ffffff";
  const { size, modules } = encodeQrMatrix(text);
  const total = (size + quiet * 2) * scale;

  const canvas = document.createElement("canvas");
  canvas.width = total;
  canvas.height = total;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = lightColor;
  ctx.fillRect(0, 0, total, total);
  ctx.fillStyle = darkColor;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
      }
    }
  }
  return canvas.toDataURL("image/png");
}

// Parse a scanned QR payload — accepts a full join URL (?room=ABC123),
// a relative query/path containing room=ABC123, or a bare 6-character code.
export function extractRoomCodeFromQr(rawText) {
  const raw = String(rawText || "").trim();
  if (!raw) return null;

  try {
    const parsed = new URL(raw, window.location.origin);
    const param = parsed.searchParams.get("room");
    if (param && /^[A-Za-z0-9]{4,12}$/.test(param.trim())) {
      return param.trim().toUpperCase();
    }
  } catch {}

  const matchParam = raw.match(/[?&]room=([A-Za-z0-9]{4,12})\b/i);
  if (matchParam) return matchParam[1].toUpperCase();

  if (/^[A-Za-z0-9]{6}$/.test(raw)) return raw.toUpperCase();
  return null;
}

// Lazy-loaded QR decoder: uses native BarcodeDetector when available, otherwise
// falls back to jsQR loaded from jsDelivr on first scan.
let _decoderPromise = null;
function getQrDecoder() {
  if (_decoderPromise) return _decoderPromise;
  _decoderPromise = (async () => {
    if (typeof window !== "undefined" && "BarcodeDetector" in window) {
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        if (Array.isArray(formats) && formats.includes("qr_code")) {
          const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
          return async (canvas) => {
            const hits = await detector.detect(canvas);
            return hits && hits[0] && hits[0].rawValue ? hits[0].rawValue : null;
          };
        }
      } catch {}
    }
    const mod = await import("https://cdn.jsdelivr.net/npm/jsqr@1.4.0/+esm");
    const jsQR = mod.default || mod;
    return async (canvas) => {
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: "attemptBoth" });
      return hit && hit.data ? hit.data : null;
    };
  })();
  return _decoderPromise;
}

export async function decodeQrFromCanvas(canvas) {
  if (!canvas || !canvas.width || !canvas.height) return null;
  const decode = await getQrDecoder();
  return decode(canvas);
}

export async function decodeQrFromImageFile(file) {
  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = () => rej(new Error("Could not read image"));
      img.src = bitmapUrl;
    });
    const maxDim = 1200;
    const ratio = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * ratio));
    canvas.height = Math.max(1, Math.round(img.height * ratio));
    canvas.getContext("2d", { willReadFrequently: true }).drawImage(img, 0, 0, canvas.width, canvas.height);
    return await decodeQrFromCanvas(canvas);
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}
