// Condition evaluation (Rule Language §1.3, §1.4). Every condition is exactly true or false.

import { isNum, numEq } from './num.js';

const nfcLower = (s) => s.normalize('NFC').toLowerCase();
const isMissing = (v) => v === undefined || v === null;
// JSON types: number (JS number or BigInt), string, boolean. Booleans are never numbers.
const jsonType = (v) => (isNum(v) ? 'number' : typeof v);
const sameJsonType = (a, b) => a !== null && b !== null && typeof a !== 'object' && typeof b !== 'object' && jsonType(a) === jsonType(b);
const same = (a, b) => sameJsonType(a, b) && (isNum(a) ? numEq(a, b) : a === b);

/** Evaluate a compiled condition. getFact(name) returns a scalar or null (missing). */
export function evalCond(c, getFact) {
  if (c === null || typeof c !== 'object' || Array.isArray(c)) return false;
  if (Object.prototype.hasOwnProperty.call(c, 'all')) {
    if (!Array.isArray(c.all)) return false;
    for (const ch of c.all) if (!evalCond(ch, getFact)) return false;
    return true;
  }
  if (Object.prototype.hasOwnProperty.call(c, 'any')) {
    if (!Array.isArray(c.any)) return false;
    for (const ch of c.any) if (evalCond(ch, getFact)) return true;
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(c, 'not')) {
    return !evalCond(c.not, getFact);
  }
  return evalLeaf(c, getFact);
}

function evalLeaf(c, getFact) {
  const v = getFact(c.fact);
  const op = c.op;
  const val = c.value;
  if (op === 'is_missing') return isMissing(v);
  if (isMissing(v)) return false;

  switch (op) {
    case 'eq':
      return same(v, val);
    case 'neq':
      return sameJsonType(v, val) && !same(v, val);
    case 'gt':
      return isNum(v) && isNum(val) && v > val;
    case 'gte':
      return isNum(v) && isNum(val) && v >= val;
    case 'lt':
      return isNum(v) && isNum(val) && v < val;
    case 'lte':
      return isNum(v) && isNum(val) && v <= val;
    case 'in':
      if (!Array.isArray(val)) return false;
      return val.some((e) => same(e, v));
    case 'not_in':
      if (!Array.isArray(val)) return false;
      return !val.some((e) => same(e, v));
    case 'contains_any': {
      if (typeof v !== 'string' || !Array.isArray(val)) return false;
      const hay = nfcLower(v);
      return val.some((e) => typeof e === 'string' && hay.includes(nfcLower(e)));
    }
    default:
      return false;
  }
}

/** Collect every fact name a condition reads. */
export function collectFacts(c, out = new Set()) {
  if (c === null || typeof c !== 'object') return out;
  if (Array.isArray(c.all)) c.all.forEach((ch) => collectFacts(ch, out));
  else if (Array.isArray(c.any)) c.any.forEach((ch) => collectFacts(ch, out));
  else if (Object.prototype.hasOwnProperty.call(c, 'not')) collectFacts(c.not, out);
  else if (typeof c.fact === 'string') out.add(c.fact);
  return out;
}
