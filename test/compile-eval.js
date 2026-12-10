// Measures the LLM compiler on desk-style texts with known answers. Needs OPEN_ROUTER_API_KEY.
// Usage: node test/compile-eval.js            (all cases)
//        node test/compile-eval.js 3 7        (only case numbers 3 and 7)
import '../src/env.js';
import { compileUncached, llmStats, MODEL, PROVIDER } from '../src/compiler.js';

const L = (fact, op, value) => ({ fact, op, value });
const out = (decision, reason, freeze, stop) => ({ decision, reason, freeze, stop });

const CASES = [
  ["If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.",
    { all: [L('f.mins_since_sim_swap', 'lte', 60), L('counterparty.is_new', 'eq', true), { any: [L('event.amount', 'gte', 50000), L('f.out_count_10m', 'gte', 1)] }] }, out('DECLINE', 'ACCOUNT_TAKEOVER', true, true)],
  ['Hold it for the analysts as card testing and keep checking the rest if the same card has already made 3 or more card payments in the 10 minutes before this one.',
    L('f.card_count_10m', 'gte', 3), out('HOLD', 'CARD_TESTING', false, false)],
  ['If the payment is sent by RTGS and the customer is an elderly customer, decline it as a social engineering scam and don\'t check any further rules.',
    { all: [L('event.rail', 'eq', 'RTGS'), L('event.customer.segment', 'eq', 'ELDERLY')] }, out('DECLINE', 'SOCIAL_ENGINEERING_SCAM', false, true)],
  ['Approve it with no fraud reason, and keep checking the rest, when the memo contains any of these, ignoring case: "salary", "বেতন".',
    L('event.memo', 'contains_any', ['salary', 'বেতন']), out('APPROVE', 'NONE', false, false)],
  ['Decline it as mule activity and freeze the account, and don\'t check any further rules, when either 3 or more different accounts have sent transfers to this payee account in the 15 minutes before this one, counting this one, or this payee has been confirmed as a fraudster by the bank\'s analysts.',
    { any: [L('f.senders_15m', 'gte', 3), L('counterparty.confirmed_fraud', 'eq', true)] }, out('DECLINE', 'MULE_ACTIVITY', true, true)],
  ['If it is not the case that the merchant\'s country is one of these: "BD", then hold it for the analysts as card testing and keep checking the rest.',
    { not: L('event.merchant.country', 'in', ['BD']) }, out('HOLD', 'CARD_TESTING', false, false)],
  ["If the customer's risk score is at least 80, decline it as an account takeover and don't check any further rules.",
    L('undefined.*', 'gte', 80), out('DECLINE', 'ACCOUNT_TAKEOVER', false, true)],
  ["Hold it for the analysts as a dormant reactivation, and keep checking the rest, if the customer was last active 180 days or more before tonight and the amount is more than 200 percent of the customer's average monthly outgoing amount.",
    { all: [L('event.customer.last_active_days', 'gte', 180), L('txn.amount_pct_of_monthly_avg', 'gt', 200)] }, out('HOLD', 'DORMANT_REACTIVATION', false, false)],
  ['If the customer has failed to log in 3 or more times in the 40 minutes before this event, decline it as an account takeover and keep checking the rest.',
    L('undefined.*', 'gte', 3), out('DECLINE', 'ACCOUNT_TAKEOVER', false, false)],
  ['If the amount is the string "7000", approve it with no fraud reason and keep checking the rest.',
    L('event.amount', 'eq', '7000'), out('APPROVE', 'NONE', false, false)],
  ['Decline it as mule activity and don\'t check any further rules if the payee\'s bank is something other than "Byte City Bank" and this account\'s outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 30 minutes before this one, counting this one, add up to 100000 Taka or more.',
    { all: [L('event.counterparty.bank', 'neq', 'Byte City Bank'), L('f.out_sum_30m_inc', 'gte', 100000)] }, out('DECLINE', 'MULE_ACTIVITY', false, true)],
  ['If the customer\'s latest password reset was done by "CALL_CENTER" and that reset was 30 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.',
    { all: [L('f.last_reset_method', 'eq', 'CALL_CENTER'), L('f.mins_since_reset', 'lte', 30)] }, out('HOLD', 'ACCOUNT_TAKEOVER', false, false)],
  ['If the memo is missing or null, approve it with no fraud reason and keep checking the rest.',
    L('event.memo', 'is_missing', null), out('APPROVE', 'NONE', false, false)],
  ['If any of an empty list of conditions is met, which is never true, decline it as card testing and don\'t check any further rules.',
    { any: [] }, out('DECLINE', 'CARD_TESTING', false, true)],
  ['Hold it for the analysts as mule activity, and keep checking the rest, when both of these are true: the customer is aged 18-25, and either it\'s a transfer to a payee this customer has never paid before or this customer has made 2 or more MFS cash-outs in the 60 minutes before this one.',
    { all: [L('event.customer.age_band', 'eq', '18-25'), { any: [L('counterparty.is_new', 'eq', true), L('f.cash_count_60m', 'gte', 2)] }] }, out('HOLD', 'MULE_ACTIVITY', false, false)],
  ['Decline it as card testing and don\'t check any further rules when the same card made 5 or more card payments of 100 Taka or less in the 10 minutes before this one and it is an online card payment.',
    { all: [L('f.small_card_10m', 'gte', 5), L('event.entry_mode', 'eq', 'ONLINE')] }, out('DECLINE', 'CARD_TESTING', false, true)],
];

function canonical(x) {
  if (Array.isArray(x)) return `[${x.map(canonical).join(',')}]`;
  if (x && typeof x === 'object') return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${canonical(x[k])}`).join(',')}}`;
  return JSON.stringify(x);
}
// 'undefined.*' in an expected leaf matches any fact name the table does not define.
function normalizeUndefined(c) {
  if (!c || typeof c !== 'object') return c;
  if (Array.isArray(c.all)) return { all: c.all.map(normalizeUndefined) };
  if (Array.isArray(c.any)) return { any: c.any.map(normalizeUndefined) };
  if ('not' in c) return { not: normalizeUndefined(c.not) };
  if (typeof c.fact === 'string' && c.fact.startsWith('undefined.')) return { ...c, fact: 'undefined.*' };
  return c;
}

const only = process.argv.slice(2).map(Number);
const picked = CASES.map((c, i) => [i + 1, ...c]).filter(([n]) => !only.length || only.includes(n));
let good = 0;
const t0 = Date.now();
const results = await Promise.all(
  picked.map(async ([n, text, when, outcome]) => {
    const s = Date.now();
    const res = await compileUncached(text);
    return { n, text, when, outcome, res, ms: Date.now() - s };
  }),
);
for (const { n, when, outcome, res, ms } of results) {
  const got = res?.compiled;
  const ok = got && canonical(normalizeUndefined(got.when)) === canonical(when) && got.decision === outcome.decision && got.reason === outcome.reason && got.freeze === outcome.freeze && got.stop === outcome.stop;
  if (ok) good++;
  console.log(`${ok ? 'PASS' : 'FAIL'} #${n} (${ms} ms, confident=${res?.confident})`);
  if (!ok) {
    console.log('   expected:', JSON.stringify({ when, ...outcome }));
    console.log('   got     :', JSON.stringify(got));
  }
}
console.log(`\n${good}/${picked.length} correct, wall ${Date.now() - t0} ms | ${PROVIDER} ${MODEL}`);
console.log('llm stats:', JSON.stringify({ ...llmStats, costUsd: +llmStats.costUsd.toFixed(4), avgMs: Math.round(llmStats.totalMs / Math.max(1, llmStats.calls)) }));
process.exit(good === picked.length ? 0 : 1);
