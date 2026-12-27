/**
 * The small amount of 4x4 matrix and quaternion math this needs, on plain arrays.
 * Matrices are column-major, as glTF stores them, and act on column vectors (p' = M * p).
 *
 * USD writes a matrix4d row by row for row vectors (p' = p * M), which is the transpose of the column-vector
 * matrix written column by column: the SAME 16 numbers in the same order. So a USD matrix's 16 values are used
 * here exactly as they are read, never transposed.
 */

export type Mat4 = Float64Array;
export type Vec3 = [number, number, number];
/** x, y, z, w (glTF's order; both USD parsers hand quaternions over in this order too). */
export type Quat = [number, number, number, number];

export function identity(): Mat4 {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function fromArray(values: ArrayLike<number>, offset = 0): Mat4 {
  const m = new Float64Array(16);
  for (let i = 0; i < 16; i++) m[i] = Number(values[offset + i]) || 0;
  return m;
}

export function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

export function invert(m: Mat4): Mat4 | null {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = m;
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11, b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30, b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (!det || !Number.isFinite(det)) return null;
  const d = 1 / det;
  const out = new Float64Array(16);
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * d;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * d;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * d;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * d;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * d;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * d;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * d;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * d;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * d;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * d;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * d;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * d;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * d;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * d;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * d;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * d;
  return out;
}

export function translation(t: ArrayLike<number>): Mat4 {
  const m = identity();
  m[12] = Number(t[0]) || 0;
  m[13] = Number(t[1]) || 0;
  m[14] = Number(t[2]) || 0;
  return m;
}

export function scaling(s: ArrayLike<number> | number): Mat4 {
  const m = identity();
  const [x, y, z] = typeof s === "number" ? [s, s, s] : [Number(s[0]), Number(s[1]), Number(s[2])];
  m[0] = x;
  m[5] = y;
  m[10] = z;
  return m;
}

/** A rotation about one axis, in degrees (USD writes every rotateX/Y/Z and rotateXYZ angle in degrees). */
export function rotationAxis(axis: "X" | "Y" | "Z", degrees: number): Mat4 {
  const a = (degrees * Math.PI) / 180;
  const c = Math.cos(a), s = Math.sin(a);
  const m = identity();
  if (axis === "X") { m[5] = c; m[6] = s; m[9] = -s; m[10] = c; }
  else if (axis === "Y") { m[0] = c; m[2] = -s; m[8] = s; m[10] = c; }
  else { m[0] = c; m[1] = s; m[4] = -s; m[5] = c; }
  return m;
}

export function fromQuat(q: ArrayLike<number>): Mat4 {
  let [x, y, z, w] = [Number(q[0]), Number(q[1]), Number(q[2]), Number(q[3])];
  const l = Math.hypot(x, y, z, w) || 1;
  x /= l; y /= l; z /= l; w /= l;
  const m = identity();
  m[0] = 1 - 2 * (y * y + z * z); m[1] = 2 * (x * y + z * w); m[2] = 2 * (x * z - y * w);
  m[4] = 2 * (x * y - z * w); m[5] = 1 - 2 * (x * x + z * z); m[6] = 2 * (y * z + x * w);
  m[8] = 2 * (x * z + y * w); m[9] = 2 * (y * z - x * w); m[10] = 1 - 2 * (x * x + y * y);
  return m;
}

export function fromTRS(t: ArrayLike<number>, r: ArrayLike<number>, s: ArrayLike<number>): Mat4 {
  return multiply(multiply(translation(t), fromQuat(r)), scaling(s));
}

/** Translation, rotation and scale of an affine matrix; a mirrored one gets its mirror on the X scale. */
export function decompose(m: Mat4): { t: Vec3; r: Quat; s: Vec3 } {
  const t: Vec3 = [m[12], m[13], m[14]];
  let sx = Math.hypot(m[0], m[1], m[2]);
  const sy = Math.hypot(m[4], m[5], m[6]);
  const sz = Math.hypot(m[8], m[9], m[10]);
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
  if (det < 0) sx = -sx;
  const ix = sx ? 1 / sx : 0, iy = sy ? 1 / sy : 0, iz = sz ? 1 / sz : 0;
  const r00 = m[0] * ix, r10 = m[1] * ix, r20 = m[2] * ix;
  const r01 = m[4] * iy, r11 = m[5] * iy, r21 = m[6] * iy;
  const r02 = m[8] * iz, r12 = m[9] * iz, r22 = m[10] * iz;
  const trace = r00 + r11 + r22;
  let x: number, y: number, z: number, w: number;
  if (trace > 0) {
    const k = 0.5 / Math.sqrt(trace + 1);
    w = 0.25 / k; x = (r21 - r12) * k; y = (r02 - r20) * k; z = (r10 - r01) * k;
  } else if (r00 > r11 && r00 > r22) {
    const k = 2 * Math.sqrt(1 + r00 - r11 - r22);
    w = (r21 - r12) / k; x = 0.25 * k; y = (r01 + r10) / k; z = (r02 + r20) / k;
  } else if (r11 > r22) {
    const k = 2 * Math.sqrt(1 + r11 - r00 - r22);
    w = (r02 - r20) / k; x = (r01 + r10) / k; y = 0.25 * k; z = (r12 + r21) / k;
  } else {
    const k = 2 * Math.sqrt(1 + r22 - r00 - r11);
    w = (r10 - r01) / k; x = (r02 + r20) / k; y = (r12 + r21) / k; z = 0.25 * k;
  }
  const l = Math.hypot(x, y, z, w) || 1;
  return { t, r: [x / l, y / l, z / l, w / l], s: [sx, sy, sz] };
}

export function transformPoint(m: Mat4, x: number, y: number, z: number): Vec3 {
  return [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]];
}

/**
 * The inverse transpose of the upper 3x3, which carries normals, ROW by row (n'[r] = sum over c of
 * N[r * 3 + c] * n[c]); null when the matrix is singular. N(r, c) = inverse(c, r), which in column-major
 * storage is inverse[r * 4 + c].
 */
export function normalMatrix(m: Mat4): number[] | null {
  const inv = invert(m);
  if (!inv) return null;
  return [inv[0], inv[1], inv[2], inv[4], inv[5], inv[6], inv[8], inv[9], inv[10]];
}

export function isIdentity(m: Mat4, eps = 1e-9): boolean {
  for (let i = 0; i < 16; i++) if (Math.abs(m[i] - (i % 5 === 0 ? 1 : 0)) > eps) return false;
  return true;
}
