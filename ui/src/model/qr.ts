/* QR Code Model 2 encoder after ISO/IEC 18004:2015 (level M, versions 1-40, byte mode UTF-8).
   Ported from Construct's dependency-free C# QrCode encoder so the UI renders scannable QR codes
   for phone pairing links without extra runtime packages. */

const MIN_VERSION = 1;
const MAX_VERSION = 40;

const ECC_PER_BLOCK = [
  0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];

const BLOCK_COUNT = [
  0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
  17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
];

export interface QrMatrix {
  readonly size: number;
  readonly modules: Uint8Array;
}

const sizeOf = (version: number) => 17 + 4 * version;
const countBits = (version: number) => (version <= 9 ? 8 : 16);

function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.floor((version * 4 + count * 2 + 1) / (count * 2 - 2)) * 2;
  const positions = new Array<number>(count);
  positions[0] = 6;
  for (let i = count - 1; i >= 1; i--) positions[i] = sizeOf(version) - 7 - (count - 1 - i) * step;
  return positions;
}

function dataModules(version: number): number {
  const size = sizeOf(version);
  let modules = size * size;
  modules -= 3 * 8 * 8;
  modules -= 2 * (size - 16);
  modules -= 2 * 15 + 1;
  if (version >= 7) modules -= 2 * 18;
  const axis = alignmentPositions(version).length;
  if (axis > 0) {
    modules -= 25 * (axis * axis - 3);
    modules += 2 * 5 * (axis - 2);
  }
  return modules;
}

const totalCodewords = (version: number) => Math.floor(dataModules(version) / 8);
const dataCodewords = (version: number) => totalCodewords(version) - ECC_PER_BLOCK[version] * BLOCK_COUNT[version];
const byteCapacity = (version: number) => Math.floor((dataCodewords(version) * 8 - 4 - countBits(version)) / 8);

function smallestVersion(byteCount: number): number | null {
  for (let v = MIN_VERSION; v <= MAX_VERSION; v++) if (byteCount <= byteCapacity(v)) return v;
  return null;
}

function encodeData(data: Uint8Array, version: number): Uint8Array {
  const capacityBits = dataCodewords(version) * 8;
  const bits = new Uint8Array(capacityBits);
  let len = 0;
  const append = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits[len++] = (value >>> i) & 1;
  };
  append(0b0100, 4);
  append(data.length, countBits(version));
  for (const v of data) append(v, 8);
  append(0, Math.min(4, capacityBits - len));
  append(0, (8 - (len % 8)) % 8);
  for (let pad = 0; len < capacityBits; pad ^= 1) append(pad === 0 ? 0xec : 0x11, 8);
  const bytes = new Uint8Array(len >> 3);
  for (let i = 0; i < len; i++) if (bits[i]) bytes[i >> 3] |= 0x80 >>> (i & 7);
  return bytes;
}

function gfMul(x: number, y: number): number {
  let product = 0;
  for (let i = 7; i >= 0; i--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    if ((y >>> i) & 1) product ^= x;
  }
  return product & 0xff;
}

function rsGenerator(degree: number): Uint8Array {
  const g = new Uint8Array(degree + 1);
  g[0] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let k = i + 1; k >= 1; k--) g[k] ^= gfMul(g[k - 1], root);
    root = gfMul(root, 2);
  }
  return g;
}

function rsRemainder(data: Uint8Array, generator: Uint8Array): Uint8Array {
  const degree = generator.length - 1;
  const rem = new Uint8Array(degree);
  for (const value of data) {
    const factor = value ^ rem[0];
    rem.copyWithin(0, 1);
    rem[degree - 1] = 0;
    for (let i = 0; i < degree; i++) rem[i] ^= gfMul(generator[i + 1], factor);
  }
  return rem;
}

function interleave(version: number, data: Uint8Array): Uint8Array {
  const blockCount = BLOCK_COUNT[version];
  const eccLength = ECC_PER_BLOCK[version];
  const dc = dataCodewords(version);
  const longBlocks = dc % blockCount;
  const shortLength = Math.floor(dc / blockCount);
  const generator = rsGenerator(eccLength);

  const blocks: Uint8Array[] = [];
  const eccs: Uint8Array[] = [];
  for (let b = 0, offset = 0; b < blockCount; b++) {
    const length = shortLength + (b >= blockCount - longBlocks ? 1 : 0);
    const block = data.subarray(offset, offset + length);
    blocks.push(block);
    eccs.push(rsRemainder(block, generator));
    offset += length;
  }

  const out = new Uint8Array(totalCodewords(version));
  let pos = 0;
  for (let i = 0; i <= shortLength; i++) {
    for (const block of blocks) if (i < block.length) out[pos++] = block[i];
  }
  for (let i = 0; i < eccLength; i++) {
    for (const ecc of eccs) out[pos++] = ecc[i];
  }
  return out;
}

function formatBits(mask: number): number {
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function maskCondition(mask: number, i: number, j: number): boolean {
  switch (mask) {
    case 0: return (i + j) % 2 === 0;
    case 1: return i % 2 === 0;
    case 2: return j % 3 === 0;
    case 3: return (i + j) % 3 === 0;
    case 4: return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0;
    case 5: return ((i * j) % 2) + ((i * j) % 3) === 0;
    case 6: return (((i * j) % 2) + ((i * j) % 3)) % 2 === 0;
    default: return (((i + j) % 2) + ((i * j) % 3)) % 2 === 0;
  }
}

const LIGHT_BEFORE = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
const LIGHT_AFTER = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];

function penaltyRuns(line: Uint8Array): number {
  let score = 0;
  let run = 1;
  for (let k = 1; k <= line.length; k++) {
    if (k < line.length && line[k] === line[k - 1]) { run++; continue; }
    if (run >= 5) score += 3 + run - 5;
    run = 1;
  }
  return score;
}

function penaltyFinderLike(line: Uint8Array): number {
  let score = 0;
  const matches = (start: number, pat: number[]) => {
    for (let k = 0; k < pat.length; k++) {
      const idx = start + k;
      const dark = idx >= 0 && idx < line.length ? line[idx] : 0;
      if (dark !== pat[k]) return false;
    }
    return true;
  };
  for (let start = -4; start + LIGHT_BEFORE.length <= line.length + 4; start++) {
    if (matches(start, LIGHT_BEFORE)) score += 40;
    if (matches(start, LIGHT_AFTER)) score += 40;
  }
  return score;
}

function penaltyScore(modules: Uint8Array, size: number): number {
  let score = 0;
  const line = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    for (let k = 0; k < size; k++) line[k] = modules[i * size + k];
    score += penaltyRuns(line) + penaltyFinderLike(line);
    for (let k = 0; k < size; k++) line[k] = modules[k * size + i];
    score += penaltyRuns(line) + penaltyFinderLike(line);
  }
  for (let r = 0; r + 1 < size; r++) {
    for (let c = 0; c + 1 < size; c++) {
      const color = modules[r * size + c];
      if (modules[r * size + c + 1] === color && modules[(r + 1) * size + c] === color && modules[(r + 1) * size + c + 1] === color) score += 3;
    }
  }
  let dark = 0;
  for (const m of modules) if (m) dark++;
  const total = modules.length;
  return score + 10 * Math.floor(Math.abs(dark * 20 - total * 10) / total);
}

/** Encodes UTF-8 text into a QR Code Model 2 symbol at error correction level M. */
export function encodeQr(text: string): QrMatrix {
  const data = new TextEncoder().encode(text);
  const version = smallestVersion(data.length);
  if (version === null) throw new Error(`Text needs ${data.length} bytes; a level-M QR code holds at most ${byteCapacity(MAX_VERSION)}.`);
  const codewords = interleave(version, encodeData(data, version));
  const size = sizeOf(version);
  const modules = new Uint8Array(size * size);
  const reserved = new Uint8Array(size * size);

  const set = (r: number, c: number, dark: boolean) => {
    const idx = r * size + c;
    modules[idx] = dark ? 1 : 0;
    reserved[idx] = 1;
  };

  const drawFinder = (cr: number, cc: number) => {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const r = cr + dr, c = cc + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const ring = Math.max(Math.abs(dr), Math.abs(dc));
        set(r, c, ring !== 2 && ring !== 4);
      }
    }
  };

  const drawAlignment = (cr: number, cc: number) => {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) set(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  };

  const drawFormat = (mask: number) => {
    const bits = formatBits(mask);
    const bit = (i: number) => ((bits >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i++) set(i, 8, bit(i));
    set(7, 8, bit(6));
    set(8, 8, bit(7));
    set(8, 7, bit(8));
    for (let i = 9; i <= 14; i++) set(8, 14 - i, bit(i));
    for (let i = 0; i <= 7; i++) set(8, size - 1 - i, bit(i));
    for (let i = 8; i <= 14; i++) set(size - 15 + i, 8, bit(i));
    set(size - 8, 8, true);
  };

  const drawVersion = () => {
    if (version < 7) return;
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  };

  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  drawFinder(3, 3);
  drawFinder(3, size - 4);
  drawFinder(size - 4, 3);

  const positions = alignmentPositions(version);
  const last = positions.length - 1;
  for (let r = 0; r < positions.length; r++) {
    for (let c = 0; c < positions.length; c++) {
      const corner = (r === 0 && c === 0) || (r === 0 && c === last) || (r === last && c === 0);
      if (!corner) drawAlignment(positions[r], positions[c]);
    }
  }
  drawFormat(0);
  drawVersion();

  let bit = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2, upward = !upward) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let col = right; col >= right - 1; col--) {
        const idx = row * size + col;
        if (reserved[idx] || bit >= codewords.length * 8) continue;
        modules[idx] = (codewords[bit >> 3] >>> (7 - (bit & 7))) & 1;
        bit++;
      }
    }
  }

  const applyMask = (mask: number) => {
    for (let i = 0; i < size; i++) {
      for (let j = 0; j < size; j++) {
        const idx = i * size + j;
        if (!reserved[idx] && maskCondition(mask, i, j)) modules[idx] ^= 1;
      }
    }
  };

  let best = 0;
  let bestPenalty = Number.MAX_SAFE_INTEGER;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask);
    drawFormat(mask);
    const penalty = penaltyScore(modules, size);
    if (penalty < bestPenalty) { best = mask; bestPenalty = penalty; }
    applyMask(mask);
  }
  applyMask(best);
  drawFormat(best);

  return { size, modules };
}

/** Builds the combined phone pairing URL for a host's `/vault/pair` page and an optional T3 Code pairing link.
    Refuses to attach `next` when both share the same origin (matching `vault.js` `safeNext`). */
export function buildPhonePairingUrl(webUrl: string, deviceToken: string, t3PairUrl?: string | null): { url: string; sameOriginSkipped: boolean } {
  const base = webUrl.replace(/\/+$/, '') + '/vault/pair';
  const params = [`token=${encodeURIComponent(deviceToken)}`];
  let sameOriginSkipped = false;
  if (t3PairUrl) {
    try {
      const vaultOrigin = new URL(base).origin;
      const t3Origin = new URL(t3PairUrl).origin;
      if (t3Origin !== vaultOrigin) {
        params.push(`next=${encodeURIComponent(t3PairUrl)}`);
      } else {
        sameOriginSkipped = true;
      }
    } catch {
      sameOriginSkipped = true;
    }
  }
  return { url: `${base}#${params.join('&')}`, sameOriginSkipped };
}
