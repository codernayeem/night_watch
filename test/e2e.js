// End-to-end black-box test, the way the grader sees the service.
// Rules are desk-style English, so the server must really compile them via OpenRouter.
//
//   BASE_URL=https://tailortorch-nw.algo-oasis.com node test/e2e.js     (deployed)
//   node test/e2e.js                                                     (in-process, uses .env key)
//   DEBUG_TOKEN=... also prints the server's view of each test session.
import '../src/env.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RUN = Date.now().toString(36);
let base = process.env.BASE_URL;
let pass = 0;
const fails = [];
const slow = [];

function check(name, got, exp) {
  const g = JSON.stringify(got);
  const e = JSON.stringify(exp);
  if (g === e) pass++;
  else fails.push(`${name}\n      got      ${g}\n      expected ${e}`);
}

async function post(body, raw = false) {
  const t0 = Date.now();
  const res = await fetch(`${base}/decide`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ? body : JSON.stringify(body) });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { _raw: text };
  }
  const ms = Date.now() - t0;
  if (ms > 8000) slow.push(`${body.session_id ?? '?'} seq ${body.seq ?? '?'}: ${ms} ms`);
  return { status: res.status, body: json, ms };
}

const cust = (id, extra = {}) => ({ id, segment: 'SALARIED', age_band: '26-35', account_age_days: 900, last_active_days: 1, avg_monthly_out: 20000, home_geo: 'Rajshahi', ...extra });
const T = (hh, mm, ss = 0) => `2026-12-10T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}+06:00`;
const env = (sid, seq, type, ts, rest = {}) => ({ session_id: sid, seq, type, ts, received_at: ts, ...rest });
const transfer = (sid, seq, ts, acct, cid, amount, cp, extra = {}) =>
  env(sid, seq, 'TRANSFER', ts, { customer: cust(cid), account_id: acct, amount, rail: 'NPSB', device_id: 'D-1', geo: 'Dhaka', counterparty: { account_id: cp, bank: 'X Bank', name: 'Payee', first_seen: null }, ...extra });
const start = (sid, accounts, rules, cap = 5) =>
  env(sid, 1, 'SESSION_START', T(22, 0), {
    config: { night_start: T(22, 0), night_end: T(23, 59), hold_capacity_per_hour: cap, gap_timeout_ms: 1500, accounts, rules: { version: 'E2E-1', default: { decision: 'APPROVE', reason: 'NONE' }, rules } },
  });
const rule = (id, priority, text) => ({ id, priority, enabled: true, text });

// ------------------------------------------------------------------ ledger + English rules
async function ledger() {
  const sid = `E2E-L-${RUN}`;
  const rules = [
    rule('R-FRAUD', 5, "If this payee has been confirmed as a fraudster by the bank's analysts, decline it as mule activity and don't check any further rules."),
    rule('R-BIG', 10, 'Hold it for the analysts as mule activity and keep checking the rest if the amount is at least 20000 Taka.'),
    rule('R-GIFT', 20, 'If the memo contains any of these, ignoring case: "gift", decline it as a social engineering scam, freeze the account, and don\'t check any further rules.'),
  ];
  const accts = [{ account_id: 'A-1', customer_id: 'C-1', balance: 100000 }, { account_id: 'A-2', customer_id: 'C-2', balance: 5000 }];
  let r = await post(start(sid, accts, rules, 1));
  check('L1 start ACK', [r.status, r.body.decision], [200, 'ACK']);
  r = await post(transfer(sid, 2, T(22, 10), 'A-1', 'C-1', 25000, 'X-1'));
  check('L2 hold', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after, r.body.facts], ['HOLD', ['MULE_ACTIVITY'], ['R-BIG'], 75000, { 'counterparty.confirmed_fraud': false }]);
  r = await post(transfer(sid, 3, T(22, 20), 'A-1', 'C-1', 30000, 'X-2'));
  check('L3 capacity', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after], ['APPROVE', ['HOLD_CAPACITY_EXCEEDED'], ['R-BIG'], 45000]);
  r = await post(env(sid, 4, 'ANALYST_VERDICT', T(22, 25), { ref_seq: 2, verdict: 'FRAUD' }));
  check('L4 verdict', r.body, { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });
  r = await post(transfer(sid, 5, T(22, 30), 'A-1', 'C-1', 100, 'X-1'));
  check('L5 fraud payee', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after], ['DECLINE', ['MULE_ACTIVITY'], ['R-FRAUD'], 70000]);
  r = await post(transfer(sid, 6, T(22, 31), 'A-1', 'C-1', 1000, 'A-2', { rail: 'INTERNAL' }));
  check('L6 internal', [r.body.decision, r.body.balance_after], ['APPROVE', 69000]);
  r = await post(transfer(sid, 7, T(22, 32), 'A-2', 'C-2', 6000, 'X-3', { memo: 'Eid GIFT for you' }));
  check('L7 freeze', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.actions, r.body.balance_after], ['DECLINE', ['SOCIAL_ENGINEERING_SCAM'], ['R-GIFT'], [{ type: 'FREEZE', account_id: 'A-2' }], 6000]);
  r = await post(env(sid, 8, 'SALARY_CREDIT', T(22, 33), { customer: cust('C-2'), account_id: 'A-2', amount: 500, source: 'ACME' }));
  check('L8 credit frozen', [r.body.decision, r.body.balance_after], ['APPROVE', 6500]);
  r = await post(env(sid, 9, 'BILL_PAY', T(22, 34), { customer: cust('C-2'), account_id: 'A-2', amount: 100, biller_category: 'ELECTRICITY' }));
  check('L9 frozen', [r.body.decision, r.body.reason_codes, r.body.balance_after], ['DECLINE', ['ACCOUNT_FROZEN'], 6500]);
  r = await post(env(sid, 10, 'CARD_TXN', T(22, 35), { customer: cust('C-1'), account_id: 'A-1', amount: 80000, card_id: 'K-1', merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' }, entry_mode: 'POS' }));
  check('L10 insufficient', [r.body.decision, r.body.reason_codes, r.body.balance_after], ['DECLINE', ['INSUFFICIENT_FUNDS'], 69000]);
  await post(env(sid, 11, 'SESSION_END', T(23, 0)));
  return sid;
}

// ------------------------------------------------------------------ features through English rules
async function features() {
  const sid = `E2E-F-${RUN}`;
  const rules = [
    rule('R-ATO', 10, 'Hold it for the analysts as an account takeover, and keep checking the rest, when both of these are true: the customer has failed to log in 1 or more times in the 30 minutes before this event, and this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one.'),
    rule('R-MULE', 20, "Decline it as mule activity and don't check any further rules if 3 or more different accounts have sent transfers to this payee account in the 15 minutes before this one, counting this one."),
    rule('R-PCT', 30, "Approve it with no fraud reason and keep checking the rest if the amount is more than 300 percent of the customer's average monthly outgoing amount."),
  ];
  const accts = ['1', '2', '3'].map((n) => ({ account_id: `A-${n}`, customer_id: `C-${n}`, balance: 100000 }));
  await post(start(sid, accts, rules));
  await post(env(sid, 2, 'LOGIN', T(22, 0), { customer: cust('C-1'), device_id: 'D-1', geo: 'Dhaka', success: false }));
  let r = await post(transfer(sid, 3, T(22, 5), 'A-2', 'C-2', 1000, 'X-7'));
  check('F3', [r.body.decision, r.body.matched_rules, r.body.facts], ['APPROVE', [], { 'f.failed_logins_30m': 0, 'f.out_count_10m': 0, 'f.senders_15m': 1, 'txn.amount_pct_of_monthly_avg': 5 }]);
  r = await post(transfer(sid, 4, T(22, 6), 'A-3', 'C-3', 1000, 'X-7'));
  check('F4 senders', r.body.facts?.['f.senders_15m'], 2);
  r = await post(transfer(sid, 5, T(22, 10), 'A-1', 'C-1', 70000, 'X-7'));
  check('F5 mule stop', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after, r.body.facts], ['DECLINE', ['MULE_ACTIVITY'], ['R-MULE'], 100000, { 'f.failed_logins_30m': 1, 'f.out_count_10m': 0, 'f.senders_15m': 3, 'txn.amount_pct_of_monthly_avg': 350 }]);
  r = await post(transfer(sid, 6, T(22, 12), 'A-1', 'C-1', 500, 'X-8'));
  check('F6 declined payment still in history', [r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after, r.body.facts], ['HOLD', ['ACCOUNT_TAKEOVER'], ['R-ATO'], 99500, { 'f.failed_logins_30m': 1, 'f.out_count_10m': 1, 'f.senders_15m': 1, 'txn.amount_pct_of_monthly_avg': 2 }]);
  // rules update mid-night: a new rule reads history from before the update
  r = await post(env(sid, 7, 'RULES_UPDATE', T(22, 13), { rules: { version: 'E2E-2', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [
    rule('R-SUM', 10, "If this account's outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 30 minutes before this one, counting this one, add up to 71000 Taka or more, hold it for the analysts as mule activity and keep checking the rest."),
  ] } }));
  check('F7 update ACK', [r.status, r.body.decision], [200, 'ACK']);
  r = await post(transfer(sid, 8, T(22, 14), 'A-1', 'C-1', 600, 'X-9'));
  check('F8 new rule sees old history', [r.body.decision, r.body.matched_rules, r.body.facts], ['HOLD', ['R-SUM'], { 'f.out_sum_30m_inc': 71100 }]);
  return sid;
}

// ------------------------------------------------------------------ ordering, gaps, duplicates
async function sequencing() {
  const sid = `E2E-S-${RUN}`;
  await post(start(sid, [{ account_id: 'A-9', customer_id: 'C-9', balance: 1000 }], []));
  const login = (seq, mm, success = false) => env(sid, seq, 'LOGIN', T(22, mm), { customer: cust('C-9'), device_id: 'D-9', geo: 'Dhaka', success });
  await post(login(2, 1));
  let r = await post(login(4, 3));
  check('S4 after gap', [r.status, r.body.decision, r.ms >= 1400 && r.ms < 5000], [200, 'ACK', true]);
  r = await post(login(3, 2));
  check('S3 stale', [r.status, r.body], [409, { error: 'STALE_SEQ' }]);
  r = await post(login(4, 3));
  check('S4 duplicate', [r.status, r.body.decision], [200, 'ACK']);
  r = await post(login(4, 3, true));
  check('S4 mismatch', [r.status, r.body], [409, { error: 'PAYLOAD_MISMATCH' }]);
  const [r6, r5] = await Promise.all([post(login(6, 5)), sleep(60).then(() => post(login(5, 4)))]);
  check('S6/S5 out of order', [r6.status, r5.status, r6.ms < 1400], [200, 200, true]);
  return sid;
}

// ------------------------------------------------------------------ validation
async function validation() {
  const sid = `E2E-V-${RUN}`;
  await post(start(sid, [{ account_id: 'A-5', customer_id: 'C-5', balance: 5000 }], []));
  const good = transfer(sid, 2, T(22, 5), 'A-5', 'C-5', 100, 'X-9');
  const cases = [
    ['malformed', '{oops', 'MALFORMED_JSON', true],
    ['amount 0', { ...good, amount: 0 }, 'INVALID_FIELD'],
    ['bad rail', { ...good, rail: 'SWIFT' }, 'INVALID_FIELD'],
    ['null field', { ...good, geo: null }, 'MISSING_FIELD'],
    ['unknown type', { ...good, type: 'WIRE' }, 'UNKNOWN_TYPE'],
    ['unknown session', { ...good, session_id: `NOPE-${RUN}` }, 'UNKNOWN_SESSION'],
    ['unknown account', { ...good, account_id: 'A-404' }, 'UNKNOWN_ACCOUNT'],
  ];
  for (const [name, body, code, raw] of cases) {
    const r = await post(body, raw);
    check(`V ${name}`, [r.status, r.body], [400, { error: code }]);
  }
  const r = await post(good);
  check('V valid after invalids', [r.status, r.body.decision, r.body.balance_after], [200, 'APPROVE', 4900]);
  return sid;
}

async function main() {
  let server;
  if (!base) {
    const { createServer } = await import('../src/server.js');
    server = createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  }
  base = base.replace(/\/$/, '');
  const t0 = Date.now();
  const health = await fetch(`${base}/health`).then((r) => r.status).catch((e) => e.message);
  check('health', health, 200);
  const sids = await Promise.all([ledger(), features(), sequencing(), validation()]);

  console.log(`e2e against ${base}: ${pass} passed, ${fails.length} failed, ${Date.now() - t0} ms`);
  for (const f of fails) console.log('  FAIL', f);
  for (const s of slow) console.log('  SLOW (>8 s)', s);

  const info = await fetch(`${base}/info`).then((r) => r.json()).catch(() => null);
  if (info) console.log('server:', JSON.stringify({ version: info.version, commit: info.commit, llm: info.llm }));
  if (process.env.DEBUG_TOKEN && fails.length) {
    for (const sid of sids.slice(0, 2)) {
      const d = await fetch(`${base}/debug/session/${sid}`, { headers: { 'x-debug-token': process.env.DEBUG_TOKEN } }).then((r) => r.json());
      console.log(`\nserver view of ${sid} rules:`);
      for (const r of d.rules || []) console.log(`  ${r.id} ok=${r.ok} ${JSON.stringify(r.when)} -> ${r.decision}/${r.reason} stop=${r.stop}`);
    }
  }
  if (server) server.close();
  process.exit(fails.length || slow.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
