// English rule text → exact compiled rule.
//  - Outcome (decision / reason / freeze / stop) is parsed deterministically from the fixed outcome words.
//  - Condition is compiled by an LLM via OpenRouter, with N-way consensus, grounding checks and a text-keyed cache.
import './env.js';
import fs from 'node:fs';
import path from 'node:path';
import { SYSTEM_PROMPT } from './prompt.js';
import { collectFacts } from './evaluator.js';
import { isEchoedFact, isKnownFact } from './features.js';
import { isNum, parseJson, stringify } from './num.js';

const OPENROUTER_KEY = process.env.OPEN_ROUTER_API_KEY || process.env.OPENROUTER_API_KEY || '';
export const PROVIDER = 'openrouter';
export const MODEL = process.env.LLM_MODEL || 'anthropic/claude-haiku-5.5';
// OpenRouter tries these in order if the primary model errors or is rate-limited.
export const FALLBACK_MODELS = (process.env.LLM_FALLBACK_MODELS ?? 'anthropic/claude-sonnet-5.5,anthropic/claude-opus-5.5')
  .split(',').map((s) => s.trim()).filter((s) => s && s !== MODEL);
const EFFORT = process.env.LLM_EFFORT || 'low';
const CONSENSUS = Math.max(1, Number(process.env.LLM_CONSENSUS || 2));
const CALL_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 12000);
const EXTRA_CALL_BUDGET_MS = Number(process.env.LLM_EXTRA_BUDGET_MS || 4000);
const MAX_PARALLEL_CALLS = Number(process.env.LLM_MAX_PARALLEL || 96); // many nights may start at once
const CACHE_FILE = process.env.COMPILE_CACHE_FILE || path.join(process.env.DATA_DIR || path.resolve('data'), 'compile-cache.json');

const DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);
const REASONS = new Set(['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM', 'CARD_TESTING', 'DORMANT_REACTIVATION', 'NONE']);
const OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing']);

const log = (...a) => console.log(new Date().toISOString(), '[compiler]', ...a);

// ---------------------------------------------------------------- cache
const memCache = new Map(); // normText -> compiled {when, decision, reason, freeze, stop}
const inflight = new Map(); // normText -> Promise<compiled|null>
const failures = new Map(); // normText -> { count, last_error, at }
const confidence = new Map(); // normText -> true when consensus/grounding agreed

const normText = (t) => String(t).trim().replace(/\s+/g, ' ');

function loadDiskCache() {
  if (CACHE_FILE.endsWith('off')) return;
  try {
    const raw = parseJson(fs.readFileSync(CACHE_FILE, 'utf8'), { markFloats: false });
    for (const [k, v] of Object.entries(raw)) {
      memCache.set(k, v);
      diskKeys.add(k); // keep old entries in the file on the next save
    }
    log(`loaded ${memCache.size} cached rules from ${CACHE_FILE}`);
  } catch {
    /* no cache yet */
  }
}
let saveTimer = null;
const diskKeys = new Set();
function persist(key) {
  if (CACHE_FILE.endsWith('off')) return;
  diskKeys.add(key);
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
      const obj = {};
      for (const k of diskKeys) if (memCache.has(k)) obj[k] = memCache.get(k);
      fs.writeFileSync(`${CACHE_FILE}.tmp`, stringify(obj));
      fs.renameSync(`${CACHE_FILE}.tmp`, CACHE_FILE); // atomic: a crash never leaves half a file
    } catch (e) {
      log('cache save failed:', e.message);
    }
  }, 500);
}

export function cacheSize() {
  return memCache.size;
}

/** Seed a known-correct compilation (used for Night 0 and tests). */
export function seedRule(text, compiled) {
  memCache.set(normText(text), compiled);
}

// Night 0 (P-03): the Rule Language document gives the exact compilation of these texts.
const R_ATO_02 = {
  when: { all: [
    { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
    { fact: 'counterparty.is_new', op: 'eq', value: true },
    { any: [{ fact: 'event.amount', op: 'gte', value: 50000 }, { fact: 'f.out_count_10m', op: 'gte', value: 1 }] },
  ] },
  decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true, stop: true,
};
seedRule("If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.", R_ATO_02);
seedRule("Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules.", R_ATO_02);
seedRule("If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.", {
  when: { all: [{ fact: 'f.failed_logins_45m', op: 'gte', value: 2 }, { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 }] },
  decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false, stop: false,
});
loadDiskCache();

// ---------------------------------------------------------------- outcome (deterministic)
function stripQuoted(text) {
  return text.replace(/"[^"]*"/g, '""').replace(/“[^”]*”/g, '""');
}

/** Parse decision/reason/freeze/stop from the fixed outcome vocabulary. null = not sure. */
export function parseOutcome(text) {
  const t = stripQuoted(text).replace(/[’‘]/g, "'");
  const found = new Set();
  if (/\bapprov(e|es|ed|ing)\b/i.test(t)) found.add('APPROVE');
  if (/\b(hold|holds|holding|held)\b/i.test(t)) found.add('HOLD');
  if (/\bdeclin(e|es|ed|ing)\b/i.test(t)) found.add('DECLINE');
  const decision = found.size === 1 ? [...found][0] : null;

  const reasons = new Set();
  if (/account[\s-]+takeover/i.test(t)) reasons.add('ACCOUNT_TAKEOVER');
  if (/mule[\s-]+activity/i.test(t)) reasons.add('MULE_ACTIVITY');
  if (/social[\s-]+engineering[\s-]+scam/i.test(t)) reasons.add('SOCIAL_ENGINEERING_SCAM');
  if (/card[\s-]+testing/i.test(t)) reasons.add('CARD_TESTING');
  if (/dormant[\s-]+reactivation/i.test(t)) reasons.add('DORMANT_REACTIVATION');
  if (/no[\s-]+fraud[\s-]+reason/i.test(t)) reasons.add('NONE');
  const reason = reasons.size === 1 ? [...reasons][0] : null;

  const freeze = /\bfreez(e|es|ing)\b/i.test(t); // RL: freeze is said as "freeze the account"; "frozen" is only ever a condition

  const stopYes = /\bfurther rules?\b/i.test(t);
  const stopNo = /\b(check|checking|evaluate|evaluating)\s+the\s+rest\b|\bkeep\s+checking\b/i.test(t);
  const stop = stopYes && !stopNo ? true : stopNo && !stopYes ? false : null;

  return { decision, reason, freeze, stop };
}

// ---------------------------------------------------------------- validation & grounding
function validCond(c, depth = 0) {
  if (depth > 12 || c === null || typeof c !== 'object' || Array.isArray(c)) return false;
  const keys = Object.keys(c);
  if ('all' in c || 'any' in c) {
    const arr = c.all ?? c.any;
    return keys.length === 1 && Array.isArray(arr) && arr.every((ch) => validCond(ch, depth + 1));
  }
  if ('not' in c) return keys.length === 1 && validCond(c.not, depth + 1);
  if (typeof c.fact !== 'string' || !OPS.has(c.op)) return false;
  if (c.op === 'is_missing') return true;
  if (!('value' in c)) return false;
  const v = c.value;
  if (['in', 'not_in'].includes(c.op)) return Array.isArray(v);
  if (c.op === 'contains_any') return Array.isArray(v) && v.every((e) => typeof e === 'string');
  if (['gt', 'gte', 'lt', 'lte'].includes(c.op)) return isNum(v) || typeof v === 'string' || typeof v === 'boolean';
  return v === null || isNum(v) || ['string', 'boolean'].includes(typeof v);
}

function collectValues(c, nums, strs) {
  if (!c || typeof c !== 'object') return;
  if (Array.isArray(c.all)) return c.all.forEach((ch) => collectValues(ch, nums, strs));
  if (Array.isArray(c.any)) return c.any.forEach((ch) => collectValues(ch, nums, strs));
  if ('not' in c) return collectValues(c.not, nums, strs);
  const vals = Array.isArray(c.value) ? c.value : [c.value];
  for (const v of vals) {
    if (isNum(v)) nums.add(String(v));
    else if (typeof v === 'string') strs.add(v);
  }
}

// Words a text must contain for a feature family to be plausible (catches count/sum/max/"counting this one" swaps).
const FEATURE_CUES = [
  [/^f\.(out_sum_\d+m|out_sum_30m_inc|out_new_sum_90m|cust_amt_60m)$/, /\b(total|totals|sum|add(s|ed)? up|altogether|combined|in all|comes? to|came to|amount(s|ed)? to|worth)\b/i],
  [/^f\.(card_max_\d+m|cash_max_45m|tr_max_60m)$/, /\b(largest|biggest|highest|greatest|maximum|max|most|top)\b/i],
  [/^f\.(out_sum_30m_inc|agents_90m|cp_senders_30m|senders_15m|senders_to_cp_60m|card_max_120m)$/, /\b(counting|including|includes|included|plus|along with|together with|as well as)\b[^.;]{0,30}\b(this|current)\b|\b(this|current) (one|payment|transfer|event|cash-out|card payment)\b[^.;]{0,20}\b(included|counts|count|too|also)\b|\bincluding (it|this)\b/i],
];
function cuesOk(text, compiled) {
  const plain = stripQuotedKeep(text);
  for (const f of collectFacts(compiled.when)) {
    for (const [re, cue] of FEATURE_CUES) if (re.test(f) && !cue.test(plain)) return false;
  }
  return true;
}

// Deterministic repair of the one confusion seen in testing: outgoing-payment COUNT vs SUM with the same window.
// Only fires when the wording is unambiguous (count words and no sum words, or the reverse).
const SUM_CUE = FEATURE_CUES[0][1];
const COUNT_CUE = /\b(number of|how many|count of)\b|\b(at least|more than|less than|fewer than|no more than) \d+ (earlier )?outgoing payments?\b|\b\d+ or (more|less|fewer) (earlier )?outgoing payments?\b|\b\d+ (earlier )?outgoing payments?\b/i;
const COUNT_OF = { 10: 'f.out_count_10m', 15: 'f.out_count_15m', 20: 'f.out_count_20m', 25: 'f.out_count_25m', 30: 'f.out_count_30m', 60: 'f.out_cnt_60m' };
const SUM_OF = { 15: 'f.out_sum_15m', 30: 'f.out_sum_30m', 60: 'f.out_sum_60m', 90: 'f.out_sum_90m' };
export function repairCountSum(text, when) {
  const plain = stripQuotedKeep(text);
  const sumWords = SUM_CUE.test(plain);
  const countWords = COUNT_CUE.test(plain);
  if (sumWords === countWords) return when; // both or neither: leave it to the model
  const walk = (c) => {
    if (Array.isArray(c.all)) return { all: c.all.map(walk) };
    if (Array.isArray(c.any)) return { any: c.any.map(walk) };
    if (c.not) return { not: walk(c.not) };
    let m;
    if (!sumWords && (m = /^f\.out_sum_(\d+)m$/.exec(c.fact)) && COUNT_OF[m[1]]) return { ...c, fact: COUNT_OF[m[1]] };
    if (!countWords && ((m = /^f\.out_count_(\d+)m$/.exec(c.fact)) || (c.fact === 'f.out_cnt_60m' && (m = [0, '60']))) && SUM_OF[m[1]]) return { ...c, fact: SUM_OF[m[1]] };
    return c;
  };
  return walk(when);
}

/** Soft check that the compiled values come from the text. */
function grounded(text, compiled) {
  if (!cuesOk(text, compiled)) return false;
  const textNums = new Set((stripQuotedKeep(text).match(/-?\d+/g) || []).map((d) => String(BigInt(d))));
  const quoted = [...text.matchAll(/"([^"]*)"|“([^”]*)”/g)].map((m) => m[1] ?? m[2]);
  const nums = new Set();
  const strs = new Set();
  collectValues(compiled.when, nums, strs);
  for (const n of nums) if (!textNums.has(n)) return false;
  for (const q of quoted) if (!strs.has(q)) return false;
  for (const s of strs) {
    if (quoted.includes(s)) continue;
    if (/^[A-Z0-9_+\-]+$/.test(s)) continue; // published enum literal
    return false;
  }
  return true;
}
// numbers inside quoted strings are not condition numbers
function stripQuotedKeep(text) {
  return text.replace(/"[^"]*"/g, ' ').replace(/“[^”]*”/g, ' ');
}

function canonical(x) {
  if (Array.isArray(x)) return `[${x.map(canonical).join(',')}]`;
  if (x && typeof x === 'object') return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${canonical(x[k])}`).join(',')}}`;
  if (typeof x === 'bigint') return `${x}n`;
  return JSON.stringify(x);
}

/**
 * Meaning-preserving normal form used only to decide whether candidates agree:
 * all/any children are order-free, nested same-kind groups flatten, one-child groups unwrap,
 * and every name outside the keyword table is the same "undefined" (all read as missing).
 */
function normWhen(c) {
  if (!c || typeof c !== 'object') return c;
  for (const op of ['all', 'any']) {
    if (Array.isArray(c[op])) {
      const kids = [];
      for (const k of c[op].map(normWhen)) {
        if (k && Array.isArray(k[op])) kids.push(...k[op]);
        else kids.push(k);
      }
      if (kids.length === 1) return kids[0];
      kids.sort((a, b) => (canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0));
      return { [op]: kids };
    }
  }
  if ('not' in c) return { not: normWhen(c.not) };
  const fact = typeof c.fact === 'string' && isKnownFact(c.fact) ? c.fact : 'undefined';
  return c.op === 'is_missing' ? { fact, op: c.op } : { fact, op: c.op, value: c.value };
}
const agreeKey = (c) => canonical({ ...c, when: normWhen(c.when) });

// ---------------------------------------------------------------- LLM
let active = 0;
const waiters = [];
async function withSlot(fn) {
  if (active >= MAX_PARALLEL_CALLS) await new Promise((r) => waiters.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    const w = waiters.shift();
    if (w) w();
  }
}

function extractJson(txt) {
  const s = txt.indexOf('{');
  const e = txt.lastIndexOf('}');
  if (s < 0 || e <= s) throw new Error('no JSON in model output');
  return parseJson(txt.slice(s, e + 1), { markFloats: false });
}

let testModel = null;
/** Tests only: replace the model call with fn(text) → raw compiled JSON. */
export function setTestModel(fn) {
  testModel = fn;
}

const userMessage = (text) => `Rule text:\n${text}\n\nReturn only the JSON object.`;

// Spend tracking (OpenRouter reports cost per call).
export const llmStats = { calls: 0, failures: 0, costUsd: 0, promptTokens: 0, cachedTokens: 0, completionTokens: 0, totalMs: 0 };

async function callOpenRouter(text, attempt = 0) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CALL_TIMEOUT_MS);
  const started = Date.now();
  try {
    const body = {
      model: MODEL,
      ...(FALLBACK_MODELS.length ? { models: [MODEL, ...FALLBACK_MODELS] } : {}),
      max_tokens: 8000,
      messages: [
        { role: 'system', content: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: userMessage(text) },
      ],
      reasoning: { effort: EFFORT },
      usage: { include: true },
    };
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: ctl.signal,
      headers: { Authorization: `Bearer ${OPENROUTER_KEY}`, 'Content-Type': 'application/json', 'X-Title': 'night-watch' },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) {
      const msg = `openrouter ${r.status}: ${JSON.stringify(j.error || j).slice(0, 300)}`;
      const retryable = r.status === 429 || r.status >= 500 || (j.error && (j.error.code === 429 || j.error.code >= 500));
      if (retryable && attempt === 0) {
        clearTimeout(timer);
        await new Promise((res) => setTimeout(res, 400));
        return callOpenRouter(text, 1);
      }
      throw new Error(msg);
    }
    const u = j.usage || {};
    llmStats.calls++;
    llmStats.costUsd += Number(u.cost || 0);
    llmStats.promptTokens += u.prompt_tokens || 0;
    llmStats.cachedTokens += u.prompt_tokens_details?.cached_tokens || 0;
    llmStats.completionTokens += u.completion_tokens || 0;
    llmStats.totalMs += Date.now() - started;
    const choice = j.choices?.[0];
    if (choice?.finish_reason === 'refusal' || choice?.native_finish_reason === 'refusal') throw new Error('model refused');
    let content = choice?.message?.content ?? '';
    if (Array.isArray(content)) content = content.map((p) => p.text || '').join('');
    return extractJson(content);
  } catch (e) {
    llmStats.failures++;
    if (e.name === 'AbortError') throw new Error(`openrouter timeout after ${CALL_TIMEOUT_MS} ms`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function callModel(text) {
  if (testModel) return testModel(text);
  if (!OPENROUTER_KEY) throw new Error('OPEN_ROUTER_API_KEY is not set');
  return callOpenRouter(text);
}

/** One model call → validated compiled rule (outcome merged with the deterministic parse). */
async function compileOnce(text, outcome) {
  const raw = await withSlot(() => callModel(text));
  if (!raw || !validCond(raw.when)) throw new Error('invalid condition from model');
  const compiled = {
    when: repairCountSum(text, raw.when),
    decision: outcome.decision ?? (DECISIONS.has(raw.decision) ? raw.decision : null),
    reason: outcome.reason ?? (REASONS.has(raw.reason) ? raw.reason : null),
    freeze: outcome.freeze, // only the rule's own wording (freeze/frozen) can freeze; an LLM-invented freeze is ignored
    stop: outcome.stop ?? (typeof raw.stop === 'boolean' ? raw.stop : null),
  };
  if (!compiled.decision || !compiled.reason || compiled.stop === null) throw new Error('incomplete outcome');
  if (compiled.decision !== 'DECLINE') compiled.freeze = false;
  return compiled;
}

async function compileFresh(text) {
  const started = Date.now();
  const outcome = parseOutcome(text);
  const tries = await Promise.allSettled(Array.from({ length: CONSENSUS }, () => compileOnce(text, outcome)));
  const cands = tries.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  tries.filter((r) => r.status === 'rejected').forEach((r) => log('compile attempt failed:', r.reason?.message));

  const agree = (list) => {
    const groups = new Map();
    for (const c of list) {
      const k = agreeKey(c);
      groups.set(k, [...(groups.get(k) || []), c]);
    }
    return [...groups.values()].sort((a, b) => b.length - a.length);
  };

  let groups = agree(cands);
  const unanimous = cands.length >= Math.min(2, CONSENSUS) && groups.length === 1;
  // One more call when the calls disagree, or agree on something that fails the grounding/cue checks.
  if ((!unanimous || !grounded(text, groups[0][0])) && Date.now() - started < EXTRA_CALL_BUDGET_MS) {
    try {
      cands.push(await compileOnce(text, outcome));
      groups = agree(cands);
    } catch (e) {
      log('extra compile attempt failed:', e.message);
    }
  }
  if (!cands.length) return null;

  // Votes, plus a bonus for passing the grounding/cue checks (so 1 grounded beats 2 that are not).
  const score = (g) => g.length + (grounded(text, g[0]) ? 1.5 : 0);
  const best = [...groups].sort((a, b) => score(b) - score(a))[0];
  const chosen = best[0];
  const confident = best.length >= 2 || (CONSENSUS === 1 && grounded(text, chosen));
  if (groups.length > 1) log(`consensus split (${groups.map((g) => g.length).join('/')}) for: ${text.slice(0, 80)}...`);
  return { compiled: chosen, confident: confident && grounded(text, chosen) };
}

function noteFailure(key, msg) {
  const f = failures.get(key) || { count: 0 };
  failures.set(key, { count: f.count + 1, last_error: String(msg).slice(0, 300), at: new Date().toISOString() });
}

/** Debug view of everything the compiler has seen. */
export function debugRules() {
  return {
    compiled: [...memCache.entries()].map(([text, compiled]) => ({ text, compiled, confident: confidence.get(text) ?? null })),
    in_flight: [...inflight.keys()],
    failed: [...failures.entries()].map(([text, f]) => ({ text, ...f })),
  };
}

/** Compile without any cache (for the eval script). */
export function compileUncached(text) {
  return compileFresh(normText(text));
}

/** Compile one rule text (cached, de-duplicated across sessions). Returns compiled or null. */
export function compileText(text) {
  const key = normText(text);
  if (memCache.has(key)) return Promise.resolve(memCache.get(key));
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    try {
      const res = await compileFresh(key);
      if (!res) {
        noteFailure(key, 'no valid compile');
        return null;
      }
      memCache.set(key, res.compiled);
      confidence.set(key, res.confident);
      failures.delete(key);
      persist(key); // every compile, so a restart reuses exactly the same rules
      return res.compiled;
    } catch (e) {
      log('compile failed:', e.message);
      noteFailure(key, e.message);
      return null;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

function cmpCodePoints(a, b) {
  const A = Array.from(a);
  const B = Array.from(b);
  for (let i = 0; i < Math.min(A.length, B.length); i++) {
    const d = A[i].codePointAt(0) - B[i].codePointAt(0);
    if (d) return d;
  }
  return A.length - B.length;
}

const enabledRules = (ruleset) =>
  (ruleset && Array.isArray(ruleset.rules) ? ruleset.rules : []).filter((r) => r && r.enabled === true && typeof r.text === 'string');

/** Start compiling a ruleset's texts early (e.g. a RULES_UPDATE still waiting for its turn). */
export function prefetchRuleset(ruleset) {
  for (const r of enabledRules(ruleset)) compileText(r.text);
}

/**
 * Compile a whole ruleset into a *live* object, returned immediately:
 *   { version, default, rules, echoFacts, done, ready }
 * Each rule switches to ok=true as soon as its compile finishes, so a slow compile never
 * downgrades the rest of the night: events evaluated before it finishes skip only that rule.
 * Never throws; a rule that cannot be compiled never matches.
 */
export function compileRuleset(ruleset) {
  const rs = ruleset && typeof ruleset === 'object' ? ruleset : {};
  const def = rs.default && typeof rs.default === 'object' ? rs.default : { decision: 'APPROVE', reason: 'NONE' };
  const rules = enabledRules(rs).map((r) => ({
    id: String(r.id),
    priority: isNum(r.priority) ? r.priority : 0,
    text: r.text,
    ok: false,
    when: { any: [] },
    decision: 'APPROVE',
    reason: 'NONE',
    freeze: false,
    stop: false,
  }));
  rules.sort((a, b) => (a.priority < b.priority ? -1 : a.priority > b.priority ? 1 : 0) || cmpCodePoints(a.id, b.id));

  const live = {
    version: rs.version,
    default: { decision: def.decision || 'APPROVE', reason: def.reason || 'NONE' },
    rules,
    echoFacts: [],
    done: rules.length === 0,
    ready: null,
  };
  const refreshEcho = () => {
    const echo = new Set();
    for (const r of rules) if (r.ok) for (const f of collectFacts(r.when)) if (isEchoedFact(f)) echo.add(f);
    live.echoFacts = [...echo];
  };
  live.ready = Promise.all(
    rules.map(async (r) => {
      const c = await compileText(r.text);
      if (!c) {
        log(`RULE NOT COMPILED: ${r.id} (${rs.version})`);
        return;
      }
      Object.assign(r, { ok: true, when: c.when, decision: c.decision, reason: c.reason, freeze: c.freeze, stop: c.stop });
      refreshEcho();
    }),
  ).then(() => {
    live.done = true;
    return live;
  });
  return live;
}
