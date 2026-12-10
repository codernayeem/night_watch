// Condition evaluation (Rule Language §1.3, §1.4). Every condition is exactly true or false.

const nfcLower = (s) => s.normalize('NFC').toLowerCase();
const isMissing = (v) => v === undefined || v === null;
const sameJsonType = (a, b) => typeof a === typeof b && a !== null && b !== null && typeof a !== 'object';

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
      return sameJsonType(v, val) && v === val;
    case 'neq':
      return sameJsonType(v, val) && v !== val;
    case 'gt':
      return typeof v === 'number' && typeof val === 'number' && v > val;
    case 'gte':
      return typeof v === 'number' && typeof val === 'number' && v >= val;
    case 'lt':
      return typeof v === 'number' && typeof val === 'number' && v < val;
    case 'lte':
      return typeof v === 'number' && typeof val === 'number' && v <= val;
    case 'in':
      if (!Array.isArray(val)) return false;
      return val.some((e) => sameJsonType(e, v) && e === v);
    case 'not_in':
      if (!Array.isArray(val)) return false;
      return !val.some((e) => sameJsonType(e, v) && e === v);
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
