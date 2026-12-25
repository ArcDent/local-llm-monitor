/* 本地生成二维码，给手机绑定用。按 ISO/IEC 18004 只实现用得到的部分：字节模式，纠错等级 M，版本 1 到 20，最多 666 字节。 */

// 纠错等级 M 下，每个版本的每块纠错码字数，和分块 [块数, 每块数据码字数]。
const LEVEL_M: [number, ...[number, number][]][] = [
  [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]], [16, [4, 27]], [18, [4, 31]],
  [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]], [30, [1, 50], [4, 51]], [22, [6, 36], [2, 37]],
  [22, [8, 37], [1, 38]], [24, [4, 40], [5, 41]], [24, [5, 41], [5, 42]], [28, [7, 45], [3, 46]], [28, [10, 46], [1, 47]],
  [26, [9, 43], [4, 44]], [26, [3, 44], [11, 45]], [26, [3, 41], [13, 42]],
];

/* ---------- 有限域上的乘法，生成多项式 0x11D ---------- */
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x = x << 1 ^ (x & 128 ? 0x11D : 0);
}
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function checksum(data: number[], size: number): number[] {
  let poly = [1];
  for (let i = 0; i < size; i++) {
    const next = [...poly, 0];
    poly.forEach((c, k) => { next[k + 1] ^= mul(c, EXP[i]); });
    poly = next;
  }
  const rest: number[] = [...data, ...new Array<number>(size).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const head = rest[i];
    if (head) poly.forEach((c, k) => { rest[i + k] ^= mul(c, head); });
  }
  return rest.slice(data.length);
}

/** 数据分块、加纠错码，再按规定交错排好。 */
function codewords(bytes: number[], version: number): number[] {
  const [ecc, ...groups] = LEVEL_M[version - 1], total = groups.reduce((n, [count, size]) => n + count * size, 0), bits: number[] = [];
  const push = (value: number, length: number) => { for (let i = length - 1; i >= 0; i--) bits.push(value >> i & 1); };
  push(4, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  bytes.forEach(b => push(b, 8));
  push(0, Math.min(4, total * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xEC; data.length < total; pad ^= 0xEC ^ 0x11) data.push(pad);
  const blocks = groups.flatMap(([count, size]) => Array.from({ length: count }, () => data.splice(0, size)));
  const checks = blocks.map(block => checksum(block, ecc)), out: number[] = [];
  for (let i = 0; i < Math.max(...blocks.map(b => b.length)); i++) for (const block of blocks) if (i < block.length) out.push(block[i]);
  for (let i = 0; i < ecc; i++) for (const check of checks) out.push(check[i]);
  return out;
}

const bch = (value: number, poly: number, length: number) => {
  let rest = value << length;
  for (let i = 31 - Math.clz32(rest); i >= length; i--) if (rest >> i & 1) rest ^= poly << i - length;
  return value << length | rest;
};
/** 对齐图案的中心坐标。 */
function centers(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2, last = version * 4 + 10, step = Math.ceil((last - 6) / (count - 1) / 2) * 2;
  return [6, ...Array.from({ length: count - 1 }, (_, i) => last - (count - 2 - i) * step)];
}
const MASKS: ((r: number, c: number) => number)[] = [
  (r, c) => (r + c) % 2, r => r % 2, (_, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2,
  (r, c) => r * c % 2 + r * c % 3, (r, c) => (r * c % 2 + r * c % 3) % 2, (r, c) => ((r + c) % 2 + r * c % 3) % 2,
];

/** 扫起来有多难，越小越好。 */
function penalty(grid: number[][]): number {
  const size = grid.length;
  let score = 0, dark = 0;
  for (const at of [(a: number, b: number) => grid[a][b], (a: number, b: number) => grid[b][a]]) for (let a = 0; a < size; a++) {
    let run = 0, last = -1, text = '';
    for (let b = 0; b < size; b++) {
      const v = at(a, b);
      text += v;
      run = v === last ? run + 1 : 1;
      last = v;
      if (run === 5) score += 3; else if (run > 5) score++;
    }
    for (let i = 0; i + 11 <= size; i++) { const part = text.slice(i, i + 11); if (part === '10111010000' || part === '00001011101') score += 40; }
  }
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
    dark += grid[r][c];
    if (r && c && grid[r][c] === grid[r - 1][c] && grid[r][c] === grid[r][c - 1] && grid[r][c] === grid[r - 1][c - 1]) score += 3;
  }
  return score + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
}

/** 返回一个方阵，1 是深色。装不下时返回 null。 */
export function qrMatrix(text: string): number[][] | null {
  const bytes = [...new TextEncoder().encode(text)];
  const version = LEVEL_M.findIndex(([, ...groups], i) => groups.reduce((n, [count, size]) => n + count * size, 0) * 8 >= 4 + (i < 9 ? 8 : 16) + bytes.length * 8) + 1;
  if (!version) return null;
  const size = version * 4 + 17, grid = Array.from({ length: size }, () => new Array<number>(size).fill(0)), fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (r: number, c: number, v: number | boolean) => { if (r >= 0 && c >= 0 && r < size && c < size) { grid[r][c] = Number(v); fixed[r][c] = true; } };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [r, c] of [[3, 3], [3, size - 4], [size - 4, 3]]) for (let y = -4; y <= 4; y++) for (let x = -4; x <= 4; x++) { const d = Math.max(Math.abs(x), Math.abs(y)); set(r + y, c + x, d !== 2 && d !== 4); }
  const mid = centers(version), end = mid.length - 1;
  mid.forEach((r, i) => mid.forEach((c, k) => {
    if (i === 0 && (k === 0 || k === end) || i === end && k === 0) return;
    for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) set(r + y, c + x, Math.max(Math.abs(x), Math.abs(y)) !== 1);
  }));
  // 等级 M 的编号是 0，格式信息里只剩掩码号。
  const format = (mask: number) => {
    const bits = bch(mask, 0x537, 10) ^ 0x5412, bit = (i: number) => bits >> i & 1;
    for (let i = 0; i < 15; i++) {
      if (i < 8) set(8, size - 1 - i, bit(i)); else set(size - 15 + i, 8, bit(i));
      if (i < 6) set(i, 8, bit(i)); else if (i < 8) set(i + 1, 8, bit(i)); else if (i === 8) set(8, 7, bit(i)); else set(8, 14 - i, bit(i));
    }
    set(size - 8, 8, 1);
  };
  format(0);
  if (version > 6) {
    const bits = bch(version, 0x1F25, 12);
    for (let i = 0; i < 18; i++) { const a = size - 11 + i % 3, b = Math.floor(i / 3), v = bits >> i & 1; set(a, b, v); set(b, a, v); }
  }

  const stream = codewords(bytes, version);
  let at = 0;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    const up = (right + 1 & 2) === 0;
    for (let i = 0; i < size; i++) for (const c of [right, right - 1]) {
      const r = up ? size - 1 - i : i;
      if (!fixed[r][c]) { grid[r][c] = at < stream.length * 8 ? stream[at >> 3] >> 7 - (at & 7) & 1 : 0; at++; }
    }
  }
  const flip = (mask: number) => { for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!fixed[r][c] && !MASKS[mask](r, c)) grid[r][c] ^= 1; };
  let best = 0, low = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    flip(mask);
    format(mask);
    const score = penalty(grid);
    if (score < low) { low = score; best = mask; }
    flip(mask);
  }
  flip(best);
  format(best);
  return grid;
}

/** 画成一条路径，一格是一个单位，四周留 4 格。 */
export function qrPath(grid: number[][]): { size: number; d: string } {
  let d = '';
  grid.forEach((row, r) => { for (let c = 0; c < row.length; c++) if (row[c]) { let n = 1; while (row[c + n]) n++; d += `M${c + 4} ${r + 4}h${n}v1h-${n}z`; c += n; } });
  return { size: grid.length + 8, d };
}
