// Built-in facts and features (Rule Language §1.5, §1.6, §2).
// Every value is computed from the night's history exactly as the keyword table says.
// A return value of null means "missing".
import { dhakaHour, dhakaDay, parseDateDay, wholeMinutes } from './time.js';

export const OUT4 = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
export const MONEY_OUT = new Set(OUT4);
export const MONEY_IN = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);

const present = (v) => v !== undefined && v !== null;
const amountOf = (e) => (typeof e.amount === 'number' ? e.amount : null);

// Keys shared between the current event and past events.
const KEY = {
  account: (e) => e.account_id,
  customer: (e) => e.customer?.id,
  card: (e) => e.card_id,
  device: (e) => e.device_id,
  payee: (e) => e.counterparty?.account_id,
};

// "values of different types differ"
const tag = (v) => `${typeof v}:${typeof v === 'object' ? JSON.stringify(v) : String(v)}`;

/**
 * Window feature: aggregate over earlier events (and optionally the current one)
 * of the given types that share the key, whose ts lies in [t - mins, t].
 */
function windowFeature({ types, key, mins, inc = false, filter = null, agg, field = null }) {
  return (ctx) => {
    const k = key(ctx.ev);
    if (!present(k)) return null;
    const lo = ctx.t - mins * 60000;
    const items = [];
    for (const rec of ctx.history) {
      const e = rec.e;
      if (!types.includes(e.type)) continue;
      if (rec.t < lo || rec.t > ctx.t) continue;
      if (key(e) !== k) continue;
      if (filter && !filter(e)) continue;
      items.push(e);
    }
    if (inc && types.includes(ctx.ev.type) && (!filter || filter(ctx.ev))) items.push(ctx.ev);

    switch (agg) {
      case 'count':
        return items.length;
      case 'sum': {
        let s = 0;
        for (const e of items) {
          const a = amountOf(e);
          if (a !== null) s += a;
        }
        return s;
      }
      case 'max': {
        let m = null;
        for (const e of items) {
          const a = amountOf(e);
          if (a !== null && (m === null || a > m)) m = a;
        }
        return m;
      }
      case 'distinct': {
        const set = new Set();
        for (const e of items) {
          const v = field(e);
          if (present(v)) set.add(tag(v));
        }
        return set.size;
      }
      default:
        throw new Error(`bad agg ${agg}`);
    }
  };
}

/** Latest earlier event (no window) of the types sharing the key, mapped by `value`. */
function latestFeature({ types, key, filter = null, value }) {
  return (ctx) => {
    const k = key(ctx.ev);
    if (!present(k)) return null;
    for (let i = ctx.history.length - 1; i >= 0; i--) {
      const rec = ctx.history[i];
      const e = rec.e;
      if (!types.includes(e.type)) continue;
      if (rec.t > ctx.t) continue;
      if (key(e) !== k) continue;
      if (filter && !filter(e)) continue;
      const v = value(e, rec, ctx);
      return present(v) ? v : null;
    }
    return null;
  };
}

const minsSince = (e, rec, ctx) => wholeMinutes(rec.t, ctx.t);
const failed = (e) => e.success === false;
const succeeded = (e) => e.success === true;

export const FEATURES = {
  'f.agents_90m': windowFeature({ types: ['MFS_CASHOUT'], key: KEY.account, mins: 90, inc: true, agg: 'distinct', field: (e) => e.agent_id }),
  'f.bills_20m': windowFeature({ types: ['BILL_PAY'], key: KEY.account, mins: 20, agg: 'count' }),
  'f.card_30m': windowFeature({ types: ['CARD_TXN'], key: KEY.card, mins: 30, agg: 'count' }),
  'f.card_cnt_5m': windowFeature({ types: ['CARD_TXN'], key: KEY.card, mins: 5, agg: 'count' }),
  'f.card_count_10m': windowFeature({ types: ['CARD_TXN'], key: KEY.card, mins: 10, agg: 'count' }),
  'f.card_max_120m': windowFeature({ types: ['CARD_TXN'], key: KEY.card, mins: 120, inc: true, agg: 'max' }),
  'f.card_max_30m': windowFeature({ types: ['CARD_TXN'], key: KEY.card, mins: 30, agg: 'max' }),
  'f.card_txn_15m': windowFeature({ types: ['CARD_TXN'], key: KEY.card, mins: 15, agg: 'count' }),
  'f.cash_count_60m': windowFeature({ types: ['MFS_CASHOUT'], key: KEY.customer, mins: 60, agg: 'count' }),
  'f.cash_max_45m': windowFeature({ types: ['MFS_CASHOUT'], key: KEY.account, mins: 45, agg: 'max' }),
  'f.cashouts_10m': windowFeature({ types: ['MFS_CASHOUT'], key: KEY.account, mins: 10, agg: 'count' }),
  'f.cp_senders_30m': windowFeature({ types: ['TRANSFER'], key: KEY.payee, mins: 30, inc: true, agg: 'distinct', field: (e) => e.account_id }),
  'f.cust_amt_60m': windowFeature({ types: ['TRANSFER', 'LOGIN'], key: KEY.customer, mins: 60, agg: 'sum' }),
  'f.dev_big_60m': windowFeature({ types: ['TRANSFER', 'MFS_CASHOUT'], key: KEY.device, mins: 60, agg: 'count', filter: (e) => typeof e.amount === 'number' && e.amount >= 10000 }),
  'f.dev_fail_30m': windowFeature({ types: ['LOGIN'], key: KEY.device, mins: 30, agg: 'count', filter: failed }),
  'f.dev_people_60m': windowFeature({ types: ['LOGIN', 'TRANSFER'], key: KEY.device, mins: 60, agg: 'distinct', field: (e) => e.customer?.id }),
  'f.devices_60m': windowFeature({ types: ['LOGIN'], key: KEY.customer, mins: 60, agg: 'distinct', field: (e) => e.device_id }),
  'f.failed_25m': windowFeature({ types: ['LOGIN'], key: KEY.customer, mins: 25, agg: 'count', filter: failed }),
  'f.last_memo': latestFeature({ types: ['TRANSFER'], key: KEY.account, value: (e) => e.memo }),
  'f.last_out_memo': latestFeature({ types: ['TRANSFER', 'MFS_CASHOUT'], key: KEY.account, value: (e) => e.memo }),
  'f.last_reset_method': latestFeature({ types: ['PASSWORD_RESET'], key: KEY.customer, value: (e) => e.method }),
  'f.mins_since_device_change': latestFeature({ types: ['DEVICE_CHANGE'], key: KEY.customer, value: minsSince }),
  'f.mins_since_fail': latestFeature({ types: ['LOGIN'], key: KEY.customer, filter: failed, value: minsSince }),
  'f.mins_since_login': latestFeature({ types: ['LOGIN'], key: KEY.customer, filter: succeeded, value: minsSince }),
  'f.mins_since_out': latestFeature({ types: OUT4, key: KEY.account, value: minsSince }),
  'f.mins_since_reset': latestFeature({ types: ['PASSWORD_RESET'], key: KEY.customer, value: minsSince }),
  'f.mins_since_sim_swap': latestFeature({ types: ['SIM_SWAP'], key: KEY.customer, value: minsSince }),
  'f.new_device': latestFeature({ types: ['DEVICE_CHANGE'], key: KEY.customer, value: (e) => e.new_device_id }),
  'f.out_cnt_60m': windowFeature({ types: OUT4, key: KEY.account, mins: 60, agg: 'count' }),
  'f.out_new_sum_90m': windowFeature({ types: ['TRANSFER'], key: KEY.account, mins: 90, agg: 'sum', filter: (e) => !present(e.counterparty?.first_seen) }),
  'f.out_sum_30m_inc': windowFeature({ types: OUT4, key: KEY.account, mins: 30, inc: true, agg: 'sum' }),
  'f.payers_60m': windowFeature({ types: ['TRANSFER'], key: KEY.payee, mins: 60, agg: 'distinct', field: (e) => e.account_id }),
  'f.senders_15m': windowFeature({ types: ['TRANSFER'], key: KEY.payee, mins: 15, inc: true, agg: 'distinct', field: (e) => e.account_id }),
  'f.senders_to_cp_60m': windowFeature({ types: ['TRANSFER'], key: KEY.payee, mins: 60, inc: true, agg: 'distinct', field: (e) => e.account_id }),
  'f.small_card_10m': windowFeature({ types: ['CARD_TXN'], key: KEY.card, mins: 10, agg: 'count', filter: (e) => typeof e.amount === 'number' && e.amount <= 100 }),
  'f.tr_max_60m': windowFeature({ types: ['TRANSFER'], key: KEY.account, mins: 60, agg: 'max' }),
};
for (const n of [20, 30, 45, 60]) {
  FEATURES[`f.failed_logins_${n}m`] = windowFeature({ types: ['LOGIN'], key: KEY.customer, mins: n, agg: 'count', filter: failed });
}
for (const n of [10, 15, 20, 25, 30]) {
  FEATURES[`f.out_count_${n}m`] = windowFeature({ types: OUT4, key: KEY.account, mins: n, agg: 'count' });
}
for (const n of [15, 30, 60, 90]) {
  FEATURES[`f.out_sum_${n}m`] = windowFeature({ types: OUT4, key: KEY.account, mins: n, agg: 'sum' });
}

export const BUILTINS = {
  'account.balance': (ctx) => (MONEY_OUT.has(ctx.ev.type) ? ctx.available : null),
  'txn.hour': (ctx) => (MONEY_OUT.has(ctx.ev.type) ? dhakaHour(ctx.t) : null),
  'txn.geo_is_home': (ctx) => {
    if (!MONEY_OUT.has(ctx.ev.type) || !present(ctx.ev.geo)) return null;
    return ctx.ev.geo === ctx.ev.customer?.home_geo;
  },
  'txn.amount_pct_of_monthly_avg': (ctx) => {
    if (!MONEY_OUT.has(ctx.ev.type)) return null;
    const a = amountOf(ctx.ev);
    if (a === null) return null;
    const avg = typeof ctx.ev.customer?.avg_monthly_out === 'number' ? ctx.ev.customer.avg_monthly_out : 0;
    const den = Math.max(1, avg);
    // exact integer floor division
    return Number((BigInt(a) * 100n) / BigInt(Math.trunc(den)));
  },
  'counterparty.is_new': (ctx) => (ctx.ev.type === 'TRANSFER' ? !present(ctx.ev.counterparty?.first_seen) : null),
  'counterparty.first_seen_days': (ctx) => {
    if (ctx.ev.type !== 'TRANSFER') return null;
    const fs = ctx.ev.counterparty?.first_seen;
    if (!present(fs)) return null;
    const day = parseDateDay(fs);
    if (day === null) return null;
    return dhakaDay(ctx.t) - day;
  },
  'counterparty.confirmed_fraud': (ctx) => {
    if (ctx.ev.type !== 'TRANSFER') return null;
    return ctx.session.fraudPayees.has(ctx.ev.counterparty?.account_id);
  },
  'counterparty.mins_since_beneficiary_add': (ctx) => {
    if (ctx.ev.type !== 'TRANSFER') return null;
    const cust = ctx.ev.customer?.id;
    const payee = ctx.ev.counterparty?.account_id;
    if (!present(cust) || !present(payee)) return null;
    for (let i = ctx.history.length - 1; i >= 0; i--) {
      const rec = ctx.history[i];
      const e = rec.e;
      if (e.type !== 'BENEFICIARY_ADD') continue;
      if (e.customer?.id !== cust) continue;
      if (e.beneficiary?.account_id !== payee) continue;
      return wholeMinutes(rec.t, ctx.t);
    }
    return null;
  },
};

// event.* keywords defined by the keyword table. Anything else counts as missing.
export const EVENT_FIELDS = new Set([
  'event.type', 'event.amount', 'event.account_id', 'event.customer.id', 'event.customer.segment',
  'event.customer.age_band', 'event.customer.account_age_days', 'event.customer.last_active_days',
  'event.customer.avg_monthly_out', 'event.customer.home_geo', 'event.geo', 'event.device_id', 'event.rail',
  'event.memo', 'event.counterparty.account_id', 'event.counterparty.bank', 'event.counterparty.name',
  'event.counterparty.first_seen', 'event.agent_id', 'event.card_id', 'event.merchant.id',
  'event.merchant.category', 'event.merchant.country', 'event.entry_mode', 'event.biller_category',
  'event.source', 'event.source_country', 'event.success', 'event.old_device_id', 'event.new_device_id',
  'event.method', 'event.beneficiary.account_id', 'event.beneficiary.bank', 'event.beneficiary.name',
  'event.ref_seq', 'event.verdict',
]);

export function isKnownFact(name) {
  return EVENT_FIELDS.has(name) || name in BUILTINS || name in FEATURES;
}

/** True for facts that must be echoed in `facts` (built-ins + features, not event.*). */
export function isEchoedFact(name) {
  return name in BUILTINS || name in FEATURES;
}

/** Fact getter with memoization for one event evaluation. */
export function makeFactResolver(ctx) {
  const cache = new Map();
  return (name) => {
    if (cache.has(name)) return cache.get(name);
    let v = null;
    if (typeof name === 'string') {
      if (EVENT_FIELDS.has(name)) {
        v = getPath(ctx.ev, name.slice('event.'.length));
      } else if (name in BUILTINS) {
        v = BUILTINS[name](ctx);
      } else if (name in FEATURES) {
        v = FEATURES[name](ctx);
      }
    }
    if (v === undefined) v = null;
    // Facts are scalars; objects/arrays are not comparable leaves.
    if (v !== null && typeof v === 'object') v = null;
    cache.set(name, v);
    return v;
  };
}

function getPath(obj, path) {
  let cur = obj;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object' || Array.isArray(cur)) return null;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return null;
    cur = cur[part];
  }
  return cur === undefined ? null : cur;
}
