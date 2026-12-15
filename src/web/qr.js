/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, EC Level L, Versions 1-10)
 * plus compact UTF-8 half-block terminal renderer for TOTP `otpauth://` URIs.
 */

// ISO/IEC 18004 Table 9 (Error Correction Level L, Versions 1..10)
// [version, dataCodewords, ecPerBlock, [[numBlocks, dataPerBlock], ...], alignmentCenters]
const VERSION_SPECS = [
  [1, 19, 7, [[1, 19]], []],
  [2, 34, 10, [[1, 34]], [6, 18]],
  [3, 55, 15, [[1, 55]], [6, 22]],
  [4, 80, 20, [[1, 80]], [6, 26]],
  [5, 108, 26, [[1, 108]], [6, 30]],
  [6, 136, 18, [[2, 68]], [6, 34]],
  [7, 156, 20, [[2, 78]], [6, 22, 38]],
  [8, 194, 24, [[2, 97]], [6, 24, 42]],
  [9, 232, 30, [[2, 116]], [6, 26, 46]],
  [10, 274, 18, [[2, 68], [2, 69]], [6, 28, 50]],
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let i = 0; i < ecCount; i++) {
        rem[i] ^= gfMul(gen[i + 1], factor);
      }
    }
  }
  return rem;
}

function bchFormatBits(ecLevelBits, maskPattern) {
  const data = (ecLevelBits << 3) | maskPattern;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function maskCondition(pattern, r, c) {
  switch (pattern) {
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

function scoreMatrix(grid, size) {
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in row/col
  for (let r = 0; r < size; r++) {
    let runColor = grid[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (grid[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = grid[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (grid[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 same-color blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      let m1 = true;
      let m2 = true;
      for (let k = 0; k < 11; k++) {
        if (grid[r][c + k] !== p1[k]) m1 = false;
        if (grid[r][c + k] !== p2[k]) m2 = false;
      }
      if (m1 || m2) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      let m1 = true;
      let m2 = true;
      for (let k = 0; k < 11; k++) {
        if (grid[r + k][c] !== p1[k]) m1 = false;
        if (grid[r + k][c] !== p2[k]) m2 = false;
      }
      if (m1 || m2) penalty += 40;
    }
  }

  // Rule 4: Dark/light balance
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c]) dark++;
    }
  }
  const pct = (dark * 100) / (size * size);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

/**
 * Encode a UTF-8 string into a QR matrix (`number[][]` of 0/1 modules).
 * @param {string} text
 * @returns {{ version: number, size: number, modules: number[][] }}
 */
export function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ""), "utf8");
  let spec = null;
  for (const candidate of VERSION_SPECS) {
    const [ver, dataCap] = candidate;
    const lenBits = ver <= 9 ? 8 : 16;
    const totalBitsNeeded = 4 + lenBits + bytes.length * 8;
    if (Math.ceil(totalBitsNeeded / 8) <= dataCap) {
      spec = candidate;
      break;
    }
  }
  if (!spec) {
    throw new Error(`QR payload too long (${bytes.length} bytes, max 271 bytes).`);
  }

  const [version, dataCodewords, ecPerBlock, blockGroups, alignCenters] = spec;
  const size = version * 4 + 17;

  // 1. Build bit stream: Byte mode (0100) + length + payload + terminator + pad bytes
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const maxDataBits = dataCodewords * 8;
  const termLen = Math.min(4, maxDataBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataBytes.push(b);
  }
  const padBytes = [0xec, 0x11];
  for (let p = 0; dataBytes.length < dataCodewords; p++) {
    dataBytes.push(padBytes[p % 2]);
  }

  // 2. Split into Reed-Solomon blocks and interleave data + EC codewords
  const dataBlocks = [];
  const ecBlocks = [];
  let cursor = 0;
  for (const [numBlocks, blockDataLen] of blockGroups) {
    for (let i = 0; i < numBlocks; i++) {
      const slice = dataBytes.slice(cursor, cursor + blockDataLen);
      cursor += blockDataLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, ecPerBlock));
    }
  }

  const finalCodewords = [];
  const maxBlockData = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxBlockData; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) finalCodewords.push(blk[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      finalCodewords.push(ec[i]);
    }
  }

  // 3. Place function patterns and track reserved modules
  const base = Array.from({ length: size }, () => new Array(size).fill(0));
  const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));

  const setFunc = (r, c, val) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r][c] = val ? 1 : 0;
    isFunc[r][c] = true;
  };

  // Finder patterns + 1-module white separator
  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inCenter));
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const ar of alignCenters) {
    for (const ac of alignCenters) {
      if (isFunc[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setFunc(8, i, 0);
      setFunc(i, 8, 0);
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, 0);
    setFunc(i, 8, 0);
  }
  setFunc(size - 8, 8, 1); // Always-dark module

  // Version info (Versions 7+)
  if (version >= 7) {
    const vBits = bchVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // 4. Zig-zag place data + EC bits
  const allBits = [];
  for (const cw of finalCodewords) {
    for (let i = 7; i >= 0; i--) allBits.push((cw >>> i) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--; // Skip vertical timing column
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (isFunc[r][c]) continue;
        base[r][c] = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
      }
    }
    upward = !upward;
  }

  // 5. Evaluate all 8 mask patterns and choose lowest penalty score
  const writeFormat = (grid, maskPattern) => {
    // EC Level L format indicator = 0b01
    const fmt = bchFormatBits(0b01, maskPattern);
    // Bit 14 -> MSB (first placed), bit 0 -> LSB
    const bitAt = (i) => (fmt >>> i) & 1;
    // Top-left around finder
    const coords1 = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const [r, c] = coords1[i];
      grid[r][c] = bitAt(14 - i);
    }
    // Bottom-left + top-right split
    for (let i = 0; i < 7; i++) {
      grid[size - 1 - i][8] = bitAt(14 - i);
    }
    for (let i = 0; i < 8; i++) {
      grid[8][size - 8 + i] = bitAt(7 - i);
    }
  };

  let bestGrid = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) =>
      row.map((val, c) => (!isFunc[r][c] && maskCondition(mask, r, c) ? val ^ 1 : val))
    );
    writeFormat(candidate, mask);
    const score = scoreMatrix(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestGrid = candidate;
    }
  }

  return { version, size, modules: bestGrid };
}

/**
 * Render a QR code as compact UTF-8 half-block art using explicit ANSI black-on-white
 * colors (`\x1b[30;107m`) so phone cameras scan cleanly on dark, light, or colored terminals.
 * @param {string} text
 * @param {{ quietZone?: number, ansi?: boolean }} [opts]
 */
export function renderQrTerminal(text, { quietZone = 3, ansi = true } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const total = size + quietZone * 2;
  const isDark = (r, c) => {
    const mr = r - quietZone;
    const mc = c - quietZone;
    if (mr < 0 || mr >= size || mc < 0 || mc >= size) return false;
    return modules[mr][mc] === 1;
  };

  const prefix = ansi ? "\x1b[30;107m" : "";
  const suffix = ansi ? "\x1b[0m" : "";
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = "";
    for (let c = 0; c < total; c++) {
      const topDark = isDark(r, c);
      const botDark = r + 1 < total ? isDark(r + 1, c) : false;
      if (ansi) {
        // Foreground = black (30), background = bright white (107)
        if (topDark && botDark) line += "█";
        else if (topDark && !botDark) line += "▀";
        else if (!topDark && botDark) line += "▄";
        else line += " ";
      } else {
        // Plain fallback assuming dark terminal
        if (!topDark && !botDark) line += "█";
        else if (!topDark && botDark) line += "▀";
        else if (topDark && !botDark) line += "▄";
        else line += " ";
      }
    }
    lines.push(`${prefix}${line}${suffix}`);
  }
  return lines.join("\n");
}
