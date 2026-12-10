// Request validation (Problem Statement §7, §8.4). Returns null when valid, else an error code.
import { parseTs, parseDateDay } from './time.js';
import { isWhole } from './num.js';

export const EVENT_TYPES = new Set([
  'ANALYST_VERDICT', 'BENEFICIARY_ADD', 'BILL_PAY', 'CARD_TXN', 'DEVICE_CHANGE', 'LOGIN', 'MFS_CASHOUT',
  'PASSWORD_RESET', 'REMITTANCE_IN', 'RULES_UPDATE', 'SALARY_CREDIT', 'SESSION_END', 'SESSION_START', 'SIM_SWAP',
  'TRANSFER',
]);
const SEGMENTS = new Set(['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL']);
const AGE_BANDS = new Set(['18-25', '26-35', '36-45', '46-59', '60+']);
const RAILS = new Set(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
const ENTRY_MODES = new Set(['ONLINE', 'POS']);
const VERDICTS = new Set(['FRAUD', 'LEGIT']);

class Invalid extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = isWhole;

function req(obj, key) {
  if (!isObj(obj) || !Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === null || obj[key] === undefined) {
    throw new Invalid('MISSING_FIELD');
  }
  return obj[key];
}
function str(obj, key) {
  const v = req(obj, key);
  if (typeof v !== 'string') throw new Invalid('INVALID_FIELD');
  return v;
}
function int(obj, key) {
  const v = req(obj, key);
  if (!isInt(v)) throw new Invalid('INVALID_FIELD');
  return v;
}
function bool(obj, key) {
  const v = req(obj, key);
  if (typeof v !== 'boolean') throw new Invalid('INVALID_FIELD');
  return v;
}
function enumOf(obj, key, set) {
  const v = req(obj, key);
  if (typeof v !== 'string' || !set.has(v)) throw new Invalid('INVALID_FIELD');
  return v;
}
// Timestamps are always sent as YYYY-MM-DDTHH:MM:SS+06:00; any other shape or offset is malformed.
const TS_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+06:00$/;
function ts(obj, key) {
  const v = req(obj, key);
  if (typeof v !== 'string' || !TS_SHAPE.test(v) || parseTs(v) === null) throw new Invalid('INVALID_FIELD');
  return v;
}
function object(obj, key) {
  const v = req(obj, key);
  if (!isObj(v)) throw new Invalid('INVALID_FIELD');
  return v;
}
function optStr(obj, key) {
  if (!Object.prototype.hasOwnProperty.call(obj, key)) return;
  const v = obj[key];
  if (v !== null && typeof v !== 'string') throw new Invalid('INVALID_FIELD');
}
function amount(obj) {
  const v = req(obj, 'amount');
  if (!isInt(v) || v <= 0) throw new Invalid('INVALID_FIELD');
}

function customer(ev) {
  const c = object(ev, 'customer');
  str(c, 'id');
  enumOf(c, 'segment', SEGMENTS);
  enumOf(c, 'age_band', AGE_BANDS);
  // day counts and the monthly average can be 0 but never negative
  if (int(c, 'account_age_days') < 0) throw new Invalid('INVALID_FIELD');
  if (int(c, 'last_active_days') < 0) throw new Invalid('INVALID_FIELD');
  if (int(c, 'avg_monthly_out') < 0) throw new Invalid('INVALID_FIELD');
  str(c, 'home_geo');
}

function config(ev) {
  const cfg = object(ev, 'config');
  ts(cfg, 'night_start');
  ts(cfg, 'night_end');
  const cap = int(cfg, 'hold_capacity_per_hour');
  if (cap < 0) throw new Invalid('INVALID_FIELD');
  const gap = int(cfg, 'gap_timeout_ms');
  if (gap < 0) throw new Invalid('INVALID_FIELD');
  const accts = req(cfg, 'accounts');
  if (!Array.isArray(accts)) throw new Invalid('INVALID_FIELD');
  for (const a of accts) {
    if (!isObj(a)) throw new Invalid('INVALID_FIELD');
    str(a, 'account_id');
    str(a, 'customer_id');
    int(a, 'balance');
  }
  object(cfg, 'rules');
}

/** Validate shape and field types. Session/account existence is checked by the engine. */
export function validateEvent(ev) {
  try {
    if (!isObj(ev)) throw new Invalid('MALFORMED_JSON');
    str(ev, 'session_id');
    const seq = int(ev, 'seq');
    if (seq < 1) throw new Invalid('INVALID_FIELD');
    const type = req(ev, 'type');
    if (typeof type !== 'string') throw new Invalid('INVALID_FIELD');
    ts(ev, 'ts');
    ts(ev, 'received_at');
    // received_at is "never earlier than ts": earlier is an impossible value.
    if (parseTs(ev.received_at) < parseTs(ev.ts)) throw new Invalid('INVALID_FIELD');
    if (!EVENT_TYPES.has(type)) throw new Invalid('UNKNOWN_TYPE');

    switch (type) {
      case 'SESSION_START':
        config(ev);
        break;
      case 'SESSION_END':
        break;
      case 'RULES_UPDATE':
        object(ev, 'rules');
        break;
      case 'ANALYST_VERDICT':
        if (int(ev, 'ref_seq') < 1) throw new Invalid('INVALID_FIELD');
        enumOf(ev, 'verdict', VERDICTS);
        break;
      case 'BENEFICIARY_ADD': {
        customer(ev);
        const b = object(ev, 'beneficiary');
        str(b, 'account_id');
        str(b, 'bank');
        str(b, 'name');
        break;
      }
      case 'BILL_PAY':
        customer(ev);
        str(ev, 'account_id');
        amount(ev);
        str(ev, 'biller_category');
        break;
      case 'CARD_TXN': {
        customer(ev);
        str(ev, 'account_id');
        amount(ev);
        str(ev, 'card_id');
        const m = object(ev, 'merchant');
        str(m, 'id');
        str(m, 'category');
        str(m, 'country');
        enumOf(ev, 'entry_mode', ENTRY_MODES);
        break;
      }
      case 'DEVICE_CHANGE':
        customer(ev);
        str(ev, 'old_device_id');
        str(ev, 'new_device_id');
        break;
      case 'LOGIN':
        customer(ev);
        str(ev, 'device_id');
        str(ev, 'geo');
        bool(ev, 'success');
        break;
      case 'MFS_CASHOUT':
        customer(ev);
        str(ev, 'account_id');
        amount(ev);
        str(ev, 'agent_id');
        str(ev, 'geo');
        optStr(ev, 'memo');
        break;
      case 'PASSWORD_RESET':
        customer(ev);
        str(ev, 'device_id');
        str(ev, 'method');
        break;
      case 'REMITTANCE_IN':
        customer(ev);
        str(ev, 'account_id');
        amount(ev);
        str(ev, 'source_country');
        break;
      case 'SALARY_CREDIT':
        customer(ev);
        str(ev, 'account_id');
        amount(ev);
        str(ev, 'source');
        break;
      case 'SIM_SWAP':
        customer(ev);
        break;
      case 'TRANSFER': {
        customer(ev);
        str(ev, 'account_id');
        amount(ev);
        enumOf(ev, 'rail', RAILS);
        str(ev, 'device_id');
        str(ev, 'geo');
        const cp = object(ev, 'counterparty');
        str(cp, 'account_id');
        str(cp, 'bank');
        str(cp, 'name');
        if (!Object.prototype.hasOwnProperty.call(cp, 'first_seen')) throw new Invalid('MISSING_FIELD');
        if (cp.first_seen !== null && parseDateDay(cp.first_seen) === null) throw new Invalid('INVALID_FIELD');
        optStr(ev, 'memo');
        break;
      }
      default:
        break;
    }
    return null;
  } catch (e) {
    if (e instanceof Invalid) return e.code;
    throw e;
  }
}
