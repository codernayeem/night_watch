// Synthetic end-to-end scenarios for the mechanics (no LLM: rules are pre-seeded).
// Usage: node test/scenarios.js
import './no-disk-cache.js';
import { createServer } from '../src/server.js';
import { seedRule, setTestModel } from '../src/compiler.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let base;
let pass = 0;
const fails = [];

function check(name, got, exp) {
  const g = JSON.stringify(got);
  const e = JSON.stringify(exp);
  if (g === e) pass++;
  else fails.push(`${name}: got ${g} expected ${e}`);
}

async function post(body, raw = false) {
  const t0 = Date.now();
  const res = await fetch(`${base}/decide`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
  const json = await res.json();
  return { status: res.status, body: json, ms: Date.now() - t0 };
}

const cust = (id, extra = {}) => ({ id, segment: 'SALARIED', age_band: '26-35', account_age_days: 900, last_active_days: 1, avg_monthly_out: 20000, home_geo: 'Rajshahi', ...extra });
const T = (hh, mm, ss = 0) => `2026-12-10T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}+06:00`;
const env = (sid, seq, type, ts, rest = {}) => ({ session_id: sid, seq, type, ts, received_at: ts, ...rest });
const transfer = (sid, seq, ts, acct, cid, amount, cp, extra = {}) =>
  env(sid, seq, 'TRANSFER', ts, { customer: cust(cid), account_id: acct, amount, rail: 'NPSB', device_id: 'D-1', geo: 'Dhaka', counterparty: { account_id: cp, bank: 'X Bank', name: 'Payee', first_seen: null }, ...extra });

const rule = (id, priority, text, compiled) => {
  seedRule(text, compiled);
  return { id, priority, enabled: true, text };
};
const start = (sid, accounts, rules, cap = 5) =>
  env(sid, 1, 'SESSION_START', T(22, 0), {
    config: { night_start: T(22, 0), night_end: T(23, 59), hold_capacity_per_hour: cap, gap_timeout_ms: 1500, accounts, rules: { version: 'T-1', default: { decision: 'APPROVE', reason: 'NONE' }, rules } },
  });

// ------------------------------------------------------------------ A: ledger, holds, verdicts, freeze, capacity
async function scenarioLedger() {
  const sid = `A-${Date.now()}`;
  const rules = [
    rule('R-FRAUD', 5, 'TEST: payee confirmed fraud -> decline mule, stop', { when: { fact: 'counterparty.confirmed_fraud', op: 'eq', value: true }, decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false, stop: true }),
    rule('R-BIG', 10, 'TEST: amount >= 20000 -> hold mule, continue', { when: { fact: 'event.amount', op: 'gte', value: 20000 }, decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false, stop: false }),
    rule('R-GIFT', 20, 'TEST: memo contains gift -> decline scam freeze stop', { when: { fact: 'event.memo', op: 'contains_any', value: ['gift'] }, decision: 'DECLINE', reason: 'SOCIAL_ENGINEERING_SCAM', freeze: true, stop: true }),
  ];
  const accts = [{ account_id: 'A-1', customer_id: 'C-1', balance: 100000 }, { account_id: 'A-2', customer_id: 'C-2', balance: 5000 }];
  let r = await post(start(sid, accts, rules, 1));
  check('A1 start', [r.status, r.body.decision], [200, 'ACK']);

  r = await post(transfer(sid, 2, T(22, 10), 'A-1', 'C-1', 25000, 'X-1'));
  check('A2 hold', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after], ['HOLD', ['MULE_ACTIVITY'], ['R-BIG'], 75000]);
  check('A2 facts', r.body.facts, { 'counterparty.confirmed_fraud': false });

  r = await post(transfer(sid, 3, T(22, 20), 'A-1', 'C-1', 30000, 'X-2'));
  check('A3 capacity', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after], ['APPROVE', ['HOLD_CAPACITY_EXCEEDED'], ['R-BIG'], 45000]);

  r = await post(env(sid, 4, 'ANALYST_VERDICT', T(22, 25), { ref_seq: 2, verdict: 'FRAUD' }));
  check('A4 verdict ack', r.body, { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });

  r = await post(transfer(sid, 5, T(22, 30), 'A-1', 'C-1', 100, 'X-1'));
  check('A5 confirmed fraud', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after], ['DECLINE', ['MULE_ACTIVITY'], ['R-FRAUD'], 70000]);

  r = await post(transfer(sid, 6, T(22, 31), 'A-1', 'C-1', 1000, 'A-2', { rail: 'INTERNAL' }));
  check('A6 internal', [r.body.decision, r.body.balance_after], ['APPROVE', 69000]);

  r = await post(transfer(sid, 7, T(22, 32), 'A-2', 'C-2', 6000, 'X-3', { memo: 'Eid GIFT for you' }));
  check('A7 freeze', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.actions, r.body.balance_after], ['DECLINE', ['SOCIAL_ENGINEERING_SCAM'], ['R-GIFT'], [{ type: 'FREEZE', account_id: 'A-2' }], 6000]);

  r = await post(env(sid, 8, 'SALARY_CREDIT', T(22, 33), { customer: cust('C-2'), account_id: 'A-2', amount: 500, source: 'ACME' }));
  check('A8 credit frozen', [r.body.decision, r.body.reason_codes, r.body.balance_after], ['APPROVE', ['NONE'], 6500]);

  r = await post(env(sid, 9, 'BILL_PAY', T(22, 34), { customer: cust('C-2'), account_id: 'A-2', amount: 100, biller_category: 'ELECTRICITY' }));
  check('A9 frozen', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after], ['DECLINE', ['ACCOUNT_FROZEN'], [], 6500]);

  r = await post(env(sid, 10, 'CARD_TXN', T(22, 35), { customer: cust('C-1'), account_id: 'A-1', amount: 80000, card_id: 'K-1', merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' }, entry_mode: 'POS' }));
  check('A10 insufficient', [r.body.decision, r.body.reason_codes, r.body.balance_after], ['DECLINE', ['INSUFFICIENT_FUNDS'], 69000]);

  // hold + LEGIT on internal transfer credits receiver; next hour has fresh capacity
  r = await post(transfer(sid, 11, T(23, 1), 'A-1', 'C-1', 20000, 'A-2', { rail: 'INTERNAL' }));
  check('A11 hold internal', [r.body.decision, r.body.balance_after], ['HOLD', 49000]);
  r = await post(env(sid, 12, 'ANALYST_VERDICT', T(23, 2), { ref_seq: 11, verdict: 'LEGIT' }));
  r = await post(env(sid, 13, 'REMITTANCE_IN', T(23, 3), { customer: cust('C-2'), account_id: 'A-2', amount: 1, source_country: 'AE' }));
  check('A13 legit credited receiver', r.body.balance_after, 26501);
  r = await post(env(sid, 14, 'ANALYST_VERDICT', T(23, 4), { ref_seq: 11, verdict: 'FRAUD' }));
  r = await post(env(sid, 15, 'SALARY_CREDIT', T(23, 5), { customer: cust('C-1'), account_id: 'A-1', amount: 1, source: 'ACME' }));
  check('A15 repeated verdict no effect', r.body.balance_after, 49001);
}

// ------------------------------------------------------------------ B: ordering, gaps, duplicates
async function scenarioSequencing() {
  const sid = `B-${Date.now()}`;
  await post(start(sid, [{ account_id: 'A-9', customer_id: 'C-9', balance: 1000 }], []));
  const login = (seq, mm, success = false) => env(sid, seq, 'LOGIN', T(22, mm), { customer: cust('C-9'), device_id: 'D-9', geo: 'Dhaka', success });

  let r = await post(login(2, 1));
  check('B2', r.body.decision, 'ACK');

  // seq 3 is lost; seq 4 must wait ~gap timeout then be processed
  r = await post(login(4, 3));
  check('B4 after gap', [r.status, r.body.decision], [200, 'ACK']);
  check('B4 waited for gap', r.ms >= 1400 && r.ms < 3000, true);

  r = await post(login(3, 2));
  check('B3 stale', [r.status, r.body], [409, { error: 'STALE_SEQ' }]);

  r = await post(login(4, 3));
  check('B4 duplicate', [r.status, r.body.decision], [200, 'ACK']);
  r = await post(login(4, 3, true));
  check('B4 mismatch', [r.status, r.body], [409, { error: 'PAYLOAD_MISMATCH' }]);

  // out-of-order pair inside a wave: 6 before 5
  const [r6, r5] = await Promise.all([post(login(6, 5)), sleep(50).then(() => post(login(5, 4)))]);
  check('B6/B5 ooo', [r6.status, r5.status, r6.body.decision, r5.body.decision], [200, 200, 'ACK', 'ACK']);
  check('B6 fast (no gap wait)', r6.ms < 1000, true);

  // duplicate delivered while the original is still waiting
  const [d1, d2, r7] = await Promise.all([
    post(login(8, 7)),
    sleep(30).then(() => post(login(8, 7))),
    sleep(60).then(() => post(login(7, 6))),
  ]);
  check('B8 dup while pending', [d1.status, d2.status, r7.status], [200, 200, 200]);
  check('B8 no gap wait', d1.ms < 1000, true);
}

// ------------------------------------------------------------------ C: validation
async function scenarioValidation() {
  const sid = `C-${Date.now()}`;
  await post(start(sid, [{ account_id: 'A-5', customer_id: 'C-5', balance: 5000 }], []));
  let r = await post('{not json', true);
  check('C malformed', [r.status, r.body], [400, { error: 'MALFORMED_JSON' }]);
  r = await post('[1,2]', true);
  check('C not object', [r.status, r.body], [400, { error: 'MALFORMED_JSON' }]);
  const good = transfer(sid, 2, T(22, 5), 'A-5', 'C-5', 100, 'X-9');
  r = await post({ ...good, amount: 0 });
  check('C amount 0', [r.status, r.body], [400, { error: 'INVALID_FIELD' }]);
  r = await post({ ...good, amount: 10.5 });
  check('C amount float', [r.status, r.body], [400, { error: 'INVALID_FIELD' }]);
  r = await post({ ...good, rail: 'SWIFT' });
  check('C rail', [r.status, r.body], [400, { error: 'INVALID_FIELD' }]);
  r = await post({ ...good, ts: '2026-12-10 22:05:00' });
  check('C ts', [r.status, r.body], [400, { error: 'INVALID_FIELD' }]);
  r = await post({ ...good, received_at: T(22, 4) });
  check('C received_at before ts', [r.status, r.body], [400, { error: 'INVALID_FIELD' }]);
  const { geo, ...noGeo } = good; // eslint-disable-line no-unused-vars
  r = await post(noGeo);
  check('C missing', [r.status, r.body], [400, { error: 'MISSING_FIELD' }]);
  r = await post({ ...good, device_id: null });
  check('C null field', [r.status, r.body], [400, { error: 'MISSING_FIELD' }]);
  r = await post({ ...good, type: 'WIRE' });
  check('C unknown type', [r.status, r.body], [400, { error: 'UNKNOWN_TYPE' }]);
  r = await post({ ...good, session_id: 'NOPE-123' });
  check('C unknown session', [r.status, r.body], [400, { error: 'UNKNOWN_SESSION' }]);
  r = await post({ ...good, account_id: 'A-404' });
  check('C unknown account', [r.status, r.body], [400, { error: 'UNKNOWN_ACCOUNT' }]);
  r = await post({ ...good, rail: 'INTERNAL', counterparty: { ...good.counterparty, account_id: 'A-404' } });
  check('C unknown internal payee', [r.status, r.body], [400, { error: 'UNKNOWN_ACCOUNT' }]);
  // invalid events don't take the seq's turn
  r = await post(good);
  check('C valid after invalid', [r.status, r.body.decision, r.body.balance_after], [200, 'APPROVE', 4900]);
  r = await post({ ...good, seq: 3, memo: null });
  check('C memo null ok', r.status, 200);
}

// ------------------------------------------------------------------ D: features / facts
async function scenarioFeatures() {
  const sid = `D-${Date.now()}`;
  const text = 'TEST: feature probe';
  const leaves = [
    'f.out_count_10m', 'f.out_sum_30m_inc', 'f.out_sum_30m', 'f.tr_max_60m', 'f.senders_15m', 'f.payers_60m', 'f.last_memo',
    'f.mins_since_out', 'f.failed_logins_30m', 'f.devices_60m', 'f.mins_since_login', 'txn.hour', 'txn.geo_is_home',
    'txn.amount_pct_of_monthly_avg', 'account.balance', 'counterparty.is_new', 'counterparty.first_seen_days',
    'counterparty.mins_since_beneficiary_add', 'f.cust_amt_60m', 'f.dev_big_60m', 'f.card_30m', 'undefined.risk_score',
  ];
  const rules = [rule('R-P', 1, text, { when: { any: leaves.map((f) => ({ fact: f, op: 'is_missing', value: null })) }, decision: 'APPROVE', reason: 'NONE', freeze: false, stop: false })];
  const accts = [{ account_id: 'A-1', customer_id: 'C-1', balance: 100000 }, { account_id: 'A-2', customer_id: 'C-2', balance: 100000 }];
  await post(start(sid, accts, rules));
  await post(env(sid, 2, 'LOGIN', T(22, 0), { customer: cust('C-1'), device_id: 'D-1', geo: 'Dhaka', success: false }));
  await post(env(sid, 3, 'LOGIN', T(22, 5), { customer: cust('C-1'), device_id: 'D-2', geo: 'Dhaka', success: true }));
  await post(env(sid, 4, 'BENEFICIARY_ADD', T(22, 6), { customer: cust('C-1'), beneficiary: { account_id: 'X-7', bank: 'B', name: 'N' } }));
  await post(transfer(sid, 5, T(22, 10), 'A-1', 'C-1', 3000, 'X-7', { memo: 'rent', device_id: 'D-1' }));
  await post(transfer(sid, 6, T(22, 12), 'A-2', 'C-2', 15000, 'X-7', { device_id: 'D-1' }));
  const r = await post(transfer(sid, 7, T(22, 20), 'A-1', 'C-1', 5000, 'X-7', { counterparty: { account_id: 'X-7', bank: 'B', name: 'N', first_seen: '2026-12-01' }, geo: 'Rajshahi', device_id: 'D-1' }));
  check('D facts', r.body.facts, {
    'f.out_count_10m': 1, // seq 5 at 22:10 is inside [22:10, 22:20]
    'f.out_sum_30m_inc': 8000,
    'f.out_sum_30m': 3000,
    'f.tr_max_60m': 3000,
    'f.senders_15m': 2, // A-1 (current), A-2
    'f.payers_60m': 2, // A-1, A-2 earlier
    'f.last_memo': 'rent',
    'f.mins_since_out': 10,
    'f.failed_logins_30m': 1,
    'f.devices_60m': 2,
    'f.mins_since_login': 15,
    'txn.hour': 22,
    'txn.geo_is_home': true,
    'txn.amount_pct_of_monthly_avg': 25,
    'account.balance': 97000,
    'counterparty.is_new': false,
    'counterparty.first_seen_days': 9,
    'counterparty.mins_since_beneficiary_add': 14,
    'f.cust_amt_60m': 3000,
    'f.dev_big_60m': 1,
    'f.card_30m': null,
  });
  check('D decision', [r.body.decision, r.body.matched_rules], ['APPROVE', ['R-P']]);
}

// ------------------------------------------------------------------ E: rule engine semantics
async function scenarioRuleEngine() {
  const sid = `E-${Date.now()}`;
  const rules = [
    rule('R-B', 10, 'TEST: neq on missing', { when: { fact: 'event.merchant.category', op: 'neq', value: 'GROCERY' }, decision: 'DECLINE', reason: 'CARD_TESTING', freeze: false, stop: true }),
    rule('R-A', 10, 'TEST: not(neq missing)', { when: { not: { fact: 'event.merchant.category', op: 'neq', value: 'GROCERY' } }, decision: 'HOLD', reason: 'CARD_TESTING', freeze: false, stop: false }),
    rule('R-C', 20, 'TEST: bool vs number', { when: { fact: 'counterparty.is_new', op: 'eq', value: 1 }, decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false, stop: true }),
    rule('R-D', 30, 'TEST: contains empty string', { when: { fact: 'event.memo', op: 'contains_any', value: [''] }, decision: 'APPROVE', reason: 'DORMANT_REACTIVATION', freeze: false, stop: false }),
    { id: 'R-OFF', priority: 1, enabled: false, text: 'TEST: disabled' },
  ];
  await post(start(sid, [{ account_id: 'A-1', customer_id: 'C-1', balance: 100000 }], rules));
  const r = await post(transfer(sid, 2, T(22, 10), 'A-1', 'C-1', 100, 'X-1', { memo: 'Hi' }));
  // R-A (id order before R-B at same priority) matches via not(false); R-B false (missing); R-C false; R-D true.
  // reason_codes only from rules with the winning decision (HOLD), so R-D's APPROVE reason is left out.
  check('E order/missing/not', [r.body.decision, r.body.reason_codes, r.body.matched_rules], ['HOLD', ['CARD_TESTING'], ['R-A', 'R-D']]);
  check('E facts', r.body.facts, { 'counterparty.is_new': true });
}

// ------------------------------------------------------------------ F: slow compiles (fake model)
async function scenarioSlowCompile() {
  const sid = `F-${Date.now()}`;
  const fake = {
    'SLOW1: hold if amount is 500 or more, keep checking the rest': [1000, { when: { fact: 'event.amount', op: 'gte', value: 500 }, decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false, stop: false }],
    'SLOW9: decline if amount is 700 or more, and don\'t check any further rules': [9000, { when: { fact: 'event.amount', op: 'gte', value: 700 }, decision: 'DECLINE', reason: 'CARD_TESTING', freeze: false, stop: true }],
  };
  setTestModel(async (text) => {
    const [ms, out] = fake[text];
    await sleep(ms);
    return out;
  });
  const slowRule = (id, text) => ({ id, priority: 1, enabled: true, text });
  let r = await post(start(sid, [{ account_id: 'A-1', customer_id: 'C-1', balance: 100000 }], [slowRule('R-S1', Object.keys(fake)[0])]));
  check('F start waits for compile', r.ms >= 900 && r.ms < 3000, true);
  r = await post(transfer(sid, 2, T(22, 1), 'A-1', 'C-1', 600, 'X-1'));
  check('F rule live after start', [r.body.decision, r.body.matched_rules], ['HOLD', ['R-S1']]);

  const upd = env(sid, 3, 'RULES_UPDATE', T(22, 2), { rules: { version: 'T-2', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [slowRule('R-S9', Object.keys(fake)[1])] } });
  const [ru, r4] = await Promise.all([post(upd), sleep(50).then(() => post(transfer(sid, 4, T(22, 3), 'A-1', 'C-1', 800, 'X-1')))]);
  check('F update replies within budget', [ru.status, ru.ms < 7500], [200, true]);
  check('F event during slow compile answers in time', [r4.body.decision, r4.body.matched_rules, r4.ms < 7500], ['APPROVE', [], true]);
  await sleep(3500);
  r = await post(transfer(sid, 5, T(22, 4), 'A-1', 'C-1', 800, 'X-1'));
  check('F rule live once compiled', [r.body.decision, r.body.matched_rules], ['DECLINE', ['R-S9']]);
  setTestModel(null);
}

async function main() {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  // run concurrently: also exercises isolation
  await Promise.all([scenarioLedger(), scenarioSequencing(), scenarioValidation(), scenarioFeatures(), scenarioRuleEngine()]);
  await scenarioSlowCompile();
  server.close();
  console.log(`scenarios: ${pass} passed, ${fails.length} failed`);
  for (const f of fails) console.log('  FAIL', f);
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
