// Exact whole numbers. "Every number ... is a whole number and may exceed 32 bits" (Rule Language §1.4).
// Values stay plain JS numbers while they are safe integers; anything past 2^53 becomes a BigInt,
// so balances, sums and comparisons stay exact at any size.

/** A number literal written with a fraction or exponent (e.g. 100.0, 1e3): never a valid integer field. */
export class NonInteger {
  constructor(value) {
    this.value = value;
  }
  toJSON() {
    return this.value;
  }
}

export const isNum = (v) => typeof v === 'number' || typeof v === 'bigint';
export const isWhole = (v) => typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v));

/** Canonical form: safe integers as numbers, everything else unchanged. */
export function norm(v) {
  if (typeof v === 'bigint' && v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(v);
  return v;
}

export function add(a, b) {
  if (typeof a === 'number' && typeof b === 'number') {
    const s = a + b;
    if (Number.isSafeInteger(s)) return s;
  }
  return norm(BigInt(a) + BigInt(b));
}

export function sub(a, b) {
  if (typeof a === 'number' && typeof b === 'number') {
    const s = a - b;
    if (Number.isSafeInteger(s)) return s;
  }
  return norm(BigInt(a) - BigInt(b));
}

/** floor(a * 100 / max(1, b)) exactly. */
export function pctFloor(a, b) {
  const den = b > 1 ? BigInt(b) : 1n;
  const num = BigInt(a) * 100n;
  let q = num / den; // BigInt division truncates toward zero
  if (num < 0n && q * den !== num) q -= 1n;
  return norm(q);
}

/** Numeric equality across number/BigInt. */
export const numEq = (a, b) => a == b; // eslint-disable-line eqeqeq

/**
 * JSON.parse that keeps integers exact (BigInt past 2^53) and marks fraction/exponent literals.
 * Needs JSON.parse source access (Node 21+); without it, falls back to plain JSON.parse.
 */
export function parseJson(text, { markFloats = true } = {}) {
  return JSON.parse(text, function reviver(key, value, ctx) {
    if (typeof value === 'number' && ctx && typeof ctx.source === 'string') {
      if (/[.eE]/.test(ctx.source)) return markFloats ? new NonInteger(value) : value;
      if (!Number.isSafeInteger(value)) return norm(BigInt(ctx.source));
    }
    return value;
  });
}

export const JSON_SOURCE_ACCESS = (() => {
  try {
    let seen = false;
    JSON.parse('1', (k, v, ctx) => {
      seen = !!(ctx && ctx.source === '1');
      return v;
    });
    return seen;
  } catch {
    return false;
  }
})();

/** JSON.stringify that writes BigInt as plain digits. */
export function stringify(obj) {
  let big = false;
  const s = JSON.stringify(obj, (k, v) => {
    if (typeof v === 'bigint') {
      big = true;
      return `\u0000BIG${v}\u0000`;
    }
    return v;
  });
  return big ? s.replace(/"\\u0000BIG(-?\d+)\\u0000"/g, '$1') : s;
}
