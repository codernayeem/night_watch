// English rule text → exact compiled rule.
//  - Outcome (decision / reason / freeze / stop) is parsed deterministically from the fixed outcome words.
//  - Condition is compiled by Claude, with N-way consensus, grounding checks and a text-keyed cache.
import './env.js';
import fs from 'node:fs';
import path from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
import { SYSTEM_PROMPT } from './prompt.js';
import { collectFacts } from './evaluator.js';
import { isEchoedFact } from './features.js';

const MODEL = process.env.LLM_MODEL || 'claude-opus-5-5';
const EFFORT = process.env.LLM_EFFORT || 'low';
const CONSENSUS = Math.max(1, Number(process.env.LLM_CONSENSUS || 2));
const CALL_TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS || 12000);
const EXTRA_CALL_BUDGET_MS = Number(process.env.LLM_EXTRA_BUDGET_MS || 4000);
const MAX_PARALLEL_CALLS = Number(process.env.LLM_MAX_PARALLEL || 24);
const CACHE_FILE = process.env.COMPILE_CACHE_FILE || path.resolve('data', 'compile-cache.json');

const DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);
const REASONS = new Set(['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM', 'CARD_TESTING', 'DORMANT_REACTIVATION', 'NONE']);
const OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing']);

const log = (...a) => console.log(new Date().toISOString(), '[compiler]', ...a);

// ---------------------------------------------------------------- cache
const memCache = new Map(); // normText -> compiled {when, decision, reason, freeze, stop}
const inflight = new Map(); // normText -> Promise<compiled|null>

const normText = (t) => String(t).trim().replace(/\s+/g, ' ');

function loadDiskCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    for (const [k, v] of Object.entries(raw)) memCache.set(k, v);
    log(`loaded ${memCache.size} cached rules from ${CACHE_FILE}`);
  } catch {
    /* no cache yet */
  }
}
let saveTimer = null;
const diskKeys = new Set();
function persist(key) {
  diskKeys.add(key);
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
      const obj = {};
      for (const k of diskKeys) if (memCache.has(k)) obj[k] = memCache.get(k);
      fs.writeFileSync(CACHE_FILE, JSON.stringify(obj, null, 1));
    } catch (e) {
      log('cache save failed:', e.message);
    }
  }, 500);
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

  const freeze = /\bfreez(e|es|ing)\b|\bfrozen\b/i.test(t);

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
  if (['gt', 'gte', 'lt', 'lte'].includes(c.op)) return typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean';
  return v === null || ['number', 'string', 'boolean'].includes(typeof v);
}

function collectValues(c, nums, strs) {
  if (!c || typeof c !== 'object') return;
  if (Array.isArray(c.all)) return c.all.forEach((ch) => collectValues(ch, nums, strs));
  if (Array.isArray(c.any)) return c.any.forEach((ch) => collectValues(ch, nums, strs));
  if ('not' in c) return collectValues(c.not, nums, strs);
  const vals = Array.isArray(c.value) ? c.value : [c.value];
  for (const v of vals) {
    if (typeof v === 'number') nums.add(v);
    else if (typeof v === 'string') strs.add(v);
  }
}

/** Soft check that the compiled values come from the text. */
function grounded(text, compiled) {
  const textNums = new Set((stripQuotedKeep(text).match(/-?\d+/g) || []).map(Number));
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
  return JSON.stringify(x);
}

// ---------------------------------------------------------------- LLM
let client = null;
let useFallbacks = true;
let useEffort = true;
function getClient() {
  if (client) return client;
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) return null;
  client = new Anthropic({ maxRetries: 1, timeout: CALL_TIMEOUT_MS });
  return client;
}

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
  return JSON.parse(txt.slice(s, e + 1));
}

async function callModel(text) {
  const c = getClient();
  if (!c) throw new Error('no API key');
  const params = {
    model: MODEL,
    max_tokens: 8000,
    system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: `Rule text:\n${text}\n\nReturn only the JSON object.` }],
  };
  if (useEffort) params.output_config = { effort: EFFORT };

  let resp;
  try {
    resp = useFallbacks
      ? await c.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
      : await c.messages.create(params);
  } catch (e) {
    if (!(e instanceof Anthropic.BadRequestError)) throw e;
    // Degrade gracefully if this model/account rejects an optional parameter.
    if (useFallbacks) {
      useFallbacks = false;
      log('server-side fallbacks rejected; continuing without them:', e.message);
      return callModel(text);
    }
    if (useEffort) {
      useEffort = false;
      log('effort rejected; continuing without it:', e.message);
      return callModel(text);
    }
    throw e;
  }
  if (resp.stop_reason === 'refusal') throw new Error('model refused');
  const out = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return extractJson(out);
}

/** One model call → validated compiled rule (outcome merged with the deterministic parse). */
async function compileOnce(text, outcome) {
  const raw = await withSlot(() => callModel(text));
  if (!raw || !validCond(raw.when)) throw new Error('invalid condition from model');
  const compiled = {
    when: raw.when,
    decision: outcome.decision ?? (DECISIONS.has(raw.decision) ? raw.decision : null),
    reason: outcome.reason ?? (REASONS.has(raw.reason) ? raw.reason : null),
    freeze: outcome.freeze || raw.freeze === true,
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
      const k = canonical(c);
      groups.set(k, [...(groups.get(k) || []), c]);
    }
    return [...groups.values()].sort((a, b) => b.length - a.length);
  };

  let groups = agree(cands);
  const unanimous = cands.length >= Math.min(2, CONSENSUS) && groups.length === 1;
  if (!unanimous && Date.now() - started < EXTRA_CALL_BUDGET_MS) {
    try {
      cands.push(await compileOnce(text, outcome));
      groups = agree(cands);
    } catch (e) {
      log('extra compile attempt failed:', e.message);
    }
  }
  if (!cands.length) return null;

  // Prefer the biggest agreeing group; among ties prefer a grounded one.
  const best = groups.find((g) => g.length === groups[0].length && grounded(text, g[0])) || groups[0];
  const chosen = best[0];
  const confident = best.length >= 2 || (CONSENSUS === 1 && grounded(text, chosen));
  if (groups.length > 1) log(`consensus split (${groups.map((g) => g.length).join('/')}) for: ${text.slice(0, 80)}...`);
  return { compiled: chosen, confident: confident && grounded(text, chosen) };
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
      if (!res) return null;
      memCache.set(key, res.compiled);
      if (res.confident) persist(key);
      return res.compiled;
    } catch (e) {
      log('compile failed:', e.message);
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

/**
 * Compile a whole ruleset. Never throws: a rule that cannot be compiled is kept but never matches.
 * Returns { version, default, rules: [...sorted enabled rules], echoFacts: [...] }.
 */
export async function compileRuleset(ruleset) {
  const rs = ruleset && typeof ruleset === 'object' ? ruleset : {};
  const def = rs.default && typeof rs.default === 'object' ? rs.default : { decision: 'APPROVE', reason: 'NONE' };
  const list = Array.isArray(rs.rules) ? rs.rules : [];
  const enabled = list.filter((r) => r && r.enabled === true && typeof r.text === 'string');

  const compiled = await Promise.all(
    enabled.map(async (r) => {
      const c = await compileText(r.text);
      if (!c) log(`RULE NOT COMPILED: ${r.id}`);
      return {
        id: String(r.id),
        priority: Number.isFinite(r.priority) ? r.priority : 0,
        ok: !!c,
        when: c?.when ?? { any: [] },
        decision: c?.decision ?? 'APPROVE',
        reason: c?.reason ?? 'NONE',
        freeze: c?.freeze ?? false,
        stop: c?.stop ?? false,
      };
    }),
  );
  compiled.sort((a, b) => a.priority - b.priority || cmpCodePoints(a.id, b.id));

  const echo = new Set();
  for (const r of compiled) for (const f of collectFacts(r.when)) if (isEchoedFact(f)) echo.add(f);

  return {
    version: rs.version,
    default: { decision: def.decision || 'APPROVE', reason: def.reason || 'NONE' },
    rules: compiled,
    echoFacts: [...echo],
  };
}
