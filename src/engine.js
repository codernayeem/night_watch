// Sessions, sequencing (order / duplicates / gaps) and the bank's decision pipeline.
import { validateEvent } from './validate.js';
import { parseTs, dhakaHourBucket } from './time.js';
import { compileRuleset, prefetchRuleset } from './compiler.js';
import { evalCond } from './evaluator.js';
import { makeFactResolver, MONEY_IN, MONEY_OUT } from './features.js';
import { add, sub, stringify } from './num.js';
import * as journal from './journal.js';

const COMPILE_WAIT_MS = Number(process.env.COMPILE_WAIT_MS || 6000); // how long START/UPDATE replies wait for the compile
// A money event waits for a still-running compile at most until this long after it arrived.
const EVENT_BUDGET_MS = Number(process.env.EVENT_BUDGET_MS || 6000);
const MAX_BUFFER_WAIT_MS = Number(process.env.MAX_BUFFER_WAIT_MS || 6000);
const SESSION_IDLE_EVICT_MS = Number(process.env.SESSION_IDLE_EVICT_MS || 3 * 3600 * 1000);

const SEVERITY = { APPROVE: 0, HOLD: 1, DECLINE: 2 };
const EMPTY_RULESET = { default: { decision: 'APPROVE', reason: 'NONE' }, rules: [], echoFacts: [], done: true, ready: Promise.resolve() };

const log = (...a) => console.log(new Date().toISOString(), '[engine]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const ack = () => ({ decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });
const ok = (body) => ({ status: 200, body });
const err = (status, code) => ({ status, body: { error: code } });

function canonical(x) {
  if (Array.isArray(x)) return `[${x.map(canonical).join(',')}]`;
  if (x && typeof x === 'object') {
    return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${canonical(x[k])}`).join(',')}}`;
  }
  if (typeof x === 'bigint') return `${x}n`;
  return JSON.stringify(x);
}
/** Identity of a delivery's payload. received_at is network metadata, so it is excluded. */
function payloadKey(ev) {
  const { received_at, ...rest } = ev; // eslint-disable-line no-unused-vars
  return canonical(rest);
}

/**
 * Combine the matched rules into one decision + reason codes (organizer clarification, 10 Dec):
 * the strictest decision wins (DECLINE > HOLD > APPROVE), and reason_codes come only from matched rules
 * whose decision is that winning decision (evaluation order, de-duplicated, NONE dropped unless nothing else).
 */
function combine(matched, def) {
  if (!matched.length) return { decision: def.decision, reasons: [def.reason] };
  let decision = matched[0].decision;
  for (const r of matched) if (SEVERITY[r.decision] > SEVERITY[decision]) decision = r.decision;
  const reasons = [];
  for (const r of matched) if (r.decision === decision && r.reason !== 'NONE' && !reasons.includes(r.reason)) reasons.push(r.reason);
  return { decision, reasons: reasons.length ? reasons : ['NONE'] };
}

function withDeadline(promise, ms, fallback) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class Session {
  constructor(startEv) {
    const cfg = startEv.config;
    this.id = startEv.session_id;
    this.gapMs = cfg.gap_timeout_ms;
    this.holdCap = cfg.hold_capacity_per_hour;
    this.accounts = new Set();
    this.available = new Map();
    for (const a of cfg.accounts) {
      this.accounts.add(a.account_id);
      this.available.set(a.account_id, a.balance);
    }
    this.nextSeq = 1;
    this.responses = new Map(); // seq -> { key, res }
    this.pending = new Map(); // seq -> { ev, key, promise, resolve, wait }
    this.history = []; // [{ e, t }] valid, processed, non-duplicate events in seq order
    this.bySeq = new Map(); // seq -> { e, t }
    this.frozen = new Set();
    this.holds = new Map(); // seq -> { acct, amount, internalTo, open }
    this.holdsPerHour = new Map();
    this.fraudPayees = new Set();
    this.ruleset = EMPTY_RULESET; // live ruleset (see compileRuleset)
    this.draining = false;
    this.gapTimer = null;
    this.gapTimerSeq = null;
    this.lastActive = Date.now();
  }

  summary() {
    return {
      session_id: this.id,
      next_seq: this.nextSeq,
      processed: this.responses.size,
      buffered: [...this.pending.keys()].sort((a, b) => a - b),
      ruleset: this.ruleset.version ?? null,
      ruleset_compiling: !this.ruleset.done,
      idle_s: Math.round((Date.now() - this.lastActive) / 1000),
    };
  }

  detail(recent) {
    const seqs = [...this.responses.keys()].sort((a, b) => a - b).slice(-recent);
    return {
      ...this.summary(),
      gap_timeout_ms: this.gapMs,
      hold_capacity_per_hour: this.holdCap,
      balances: Object.fromEntries(this.available),
      frozen: [...this.frozen],
      holds: Object.fromEntries([...this.holds].map(([seq, h]) => [seq, h])),
      holds_per_hour: Object.fromEntries(this.holdsPerHour),
      fraud_payees: [...this.fraudPayees],
      rules: this.ruleset.rules.map((r) => ({ id: r.id, priority: r.priority, ok: r.ok, when: r.when, decision: r.decision, reason: r.reason, freeze: r.freeze, stop: r.stop, text: r.text })),
      default: this.ruleset.default,
      recent: seqs.map((seq) => {
        const rec = this.bySeq.get(seq);
        return { seq, type: rec?.e.type ?? null, ts: rec?.e.ts ?? null, status: this.responses.get(seq).res.status, body: this.responses.get(seq).res.body };
      }),
    };
  }

  /** Accept one valid delivery; resolves with the HTTP reply once its turn has been processed. */
  async submit(ev) {
    this.lastActive = Date.now();
    const key = payloadKey(ev);
    const done = this.responses.get(ev.seq);
    if (done) return done.key === key ? done.res : err(409, 'PAYLOAD_MISMATCH');
    const pend = this.pending.get(ev.seq);
    if (pend) {
      if (pend.key !== key) return err(409, 'PAYLOAD_MISMATCH');
      return pend.promise;
    }
    if (ev.seq < this.nextSeq) return err(409, 'STALE_SEQ');

    let resolve;
    const promise = new Promise((r) => {
      resolve = r;
    });
    const rec = { ev, key, resolve, promise: null, wait: null, arrivedAt: Date.now() };
    // Start compiling a rules update right away, even if it has to wait for its turn.
    if (ev.type === 'RULES_UPDATE') prefetchRuleset(ev.rules);
    // The first delivery's reply waits for the compile (bounded); duplicates answer immediately.
    rec.promise = promise.then(async (res) => {
      if (rec.wait) await withDeadline(rec.wait, Math.max(0, rec.arrivedAt + COMPILE_WAIT_MS - Date.now()), null);
      return res;
    });
    const dupPromise = promise;
    this.pending.set(ev.seq, { ...rec, promise: dupPromise, rec });
    this.drain();
    return rec.promise;
  }

  async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      for (;;) {
        const p = this.pending.get(this.nextSeq);
        if (!p) break;
        let out;
        try {
          out = await this.process(p.ev, p.arrivedAt);
        } catch (e) {
          log(`session ${this.id} seq ${p.ev.seq} crashed:`, e.stack || e.message);
          out = { res: ok(ack()) };
        }
        p.rec.wait = out.wait || null;
        this.pending.delete(p.ev.seq);
        this.responses.set(p.ev.seq, { key: p.key, res: out.res });
        journal.append(this.id, p.ev, out.res);
        this.nextSeq = p.ev.seq + 1;
        p.resolve(out.res);
      }
    } finally {
      this.draining = false;
    }
    this.armGapTimer();
  }

  armGapTimer() {
    const waiting = this.pending.size > 0 && !this.pending.has(this.nextSeq);
    if (!waiting) {
      if (this.gapTimer) clearTimeout(this.gapTimer);
      this.gapTimer = null;
      this.gapTimerSeq = null;
      return;
    }
    if (this.gapTimer && this.gapTimerSeq === this.nextSeq) return; // keep the running clock
    if (this.gapTimer) clearTimeout(this.gapTimer);
    this.gapTimerSeq = this.nextSeq;
    // Chained gaps add up (1.5 s each); cap so no buffered event waits past MAX_BUFFER_WAIT_MS.
    let oldest = Infinity;
    for (const p of this.pending.values()) oldest = Math.min(oldest, p.arrivedAt);
    const delay = Math.max(0, Math.min(this.gapMs, oldest + MAX_BUFFER_WAIT_MS - Date.now()));
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      this.gapTimerSeq = null;
      if (this.draining) return; // drain() re-arms when it finishes
      if (this.pending.size === 0 || this.pending.has(this.nextSeq)) {
        this.drain();
        return;
      }
      // Give up every missing seq up to the lowest one we hold.
      const lowest = Math.min(...this.pending.keys());
      log(`session ${this.id}: gap timeout, giving up seq ${this.nextSeq}..${lowest - 1}`);
      this.nextSeq = lowest;
      this.drain();
    }, delay);
  }

  /** Process the event whose turn it is. Returns { res, wait? }. */
  async process(ev, arrivedAt = Date.now()) {
    const t = parseTs(ev.ts);
    let res;
    let wait = null;
    switch (ev.type) {
      case 'SESSION_START':
        this.ruleset = compileRuleset(ev.config.rules);
        wait = this.ruleset.ready;
        res = ok(ack());
        break;
      case 'RULES_UPDATE':
        this.ruleset = compileRuleset(ev.rules);
        wait = this.ruleset.ready;
        res = ok(ack());
        break;
      case 'ANALYST_VERDICT':
        this.applyVerdict(ev);
        res = ok(ack());
        break;
      default:
        if (MONEY_IN.has(ev.type)) res = ok(this.moneyIn(ev));
        else if (MONEY_OUT.has(ev.type)) res = ok(await this.moneyOut(ev, t, arrivedAt));
        else res = ok(ack());
    }
    const rec = { e: ev, t };
    this.history.push(rec);
    this.bySeq.set(ev.seq, rec);
    return { res, wait };
  }

  /**
   * Rebuild state from a journaled event and the response it got (restart recovery).
   * Applies the recorded outcome instead of re-evaluating rules, so state comes back exactly.
   */
  replay(ev, res) {
    const t = parseTs(ev.ts);
    const b = res.body || {};
    if (ev.type === 'SESSION_START') this.replayRules = ev.config.rules;
    else if (ev.type === 'RULES_UPDATE') this.replayRules = ev.rules;
    else if (ev.type === 'ANALYST_VERDICT') this.applyVerdict(ev);
    else if (MONEY_IN.has(ev.type)) this.available.set(ev.account_id, add(this.available.get(ev.account_id), ev.amount));
    else if (MONEY_OUT.has(ev.type)) {
      const acct = ev.account_id;
      const avail = this.available.get(acct);
      const internalTo = ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' ? ev.counterparty?.account_id : null;
      if (b.decision === 'APPROVE') {
        this.available.set(acct, sub(avail, ev.amount));
        if (internalTo && this.available.has(internalTo)) this.available.set(internalTo, add(this.available.get(internalTo), ev.amount));
      } else if (b.decision === 'HOLD') {
        this.available.set(acct, sub(avail, ev.amount));
        this.holds.set(ev.seq, { acct, amount: ev.amount, internalTo, open: true });
        const hb = dhakaHourBucket(t);
        this.holdsPerHour.set(hb, (this.holdsPerHour.get(hb) || 0) + 1);
      } else if (b.decision === 'DECLINE' && Array.isArray(b.actions) && b.actions.some((a) => a.type === 'FREEZE')) {
        this.frozen.add(acct);
      }
    }
    const rec = { e: ev, t };
    this.history.push(rec);
    this.bySeq.set(ev.seq, rec);
    this.responses.set(ev.seq, { key: payloadKey(ev), res });
    this.nextSeq = ev.seq + 1;
  }

  /** After replay: put the latest ruleset back in force (compiles come from the disk cache). */
  finishReplay() {
    if (this.replayRules) this.ruleset = compileRuleset(this.replayRules);
    delete this.replayRules;
    this.lastActive = Date.now();
  }

  /** Drop this session (reset): stop its timer and release anything waiting. */
  close() {
    if (this.gapTimer) clearTimeout(this.gapTimer);
    for (const p of this.pending.values()) p.resolve(err(400, 'UNKNOWN_SESSION'));
    this.pending.clear();
  }

  applyVerdict(ev) {
    const ref = this.bySeq.get(ev.ref_seq);
    if (!ref || ev.ref_seq >= ev.seq) return;
    const hold = this.holds.get(ev.ref_seq);
    if (hold && hold.open) {
      hold.open = false;
      if (ev.verdict === 'FRAUD') {
        this.available.set(hold.acct, add(this.available.get(hold.acct), hold.amount)); // released
      } else if (hold.internalTo && this.available.has(hold.internalTo)) {
        this.available.set(hold.internalTo, add(this.available.get(hold.internalTo), hold.amount)); // captured
      }
    }
    if (ev.verdict === 'FRAUD' && ref.e.type === 'TRANSFER') {
      const payee = ref.e.counterparty?.account_id;
      if (payee !== undefined && payee !== null) this.fraudPayees.add(payee);
    }
  }

  moneyIn(ev) {
    const acct = ev.account_id;
    const bal = add(this.available.get(acct), ev.amount);
    this.available.set(acct, bal);
    return {
      decision: 'APPROVE',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
      balance_after: bal,
      explanation: `APPROVE: ${ev.type} of ${ev.amount} Taka credited to ${acct}; no rules apply to money coming in.`,
    };
  }

  async moneyOut(ev, t, arrivedAt) {
    const acct = ev.account_id;
    const amt = ev.amount;
    const avail = this.available.get(acct);

    if (this.frozen.has(acct)) {
      return {
        decision: 'DECLINE', reason_codes: ['ACCOUNT_FROZEN'], matched_rules: [], actions: [], balance_after: avail,
        explanation: `DECLINE: account ${acct} is frozen.`,
      };
    }
    if (avail < amt) {
      return {
        decision: 'DECLINE', reason_codes: ['INSUFFICIENT_FUNDS'], matched_rules: [], actions: [], balance_after: avail,
        explanation: `DECLINE: available balance ${avail} is lower than the amount ${amt}.`,
      };
    }

    const rs = this.ruleset;
    if (!rs.done) {
      const budget = Math.max(0, arrivedAt + EVENT_BUDGET_MS - Date.now());
      await withDeadline(rs.ready, budget, null);
      if (!rs.done) log(`session ${this.id} seq ${ev.seq}: evaluated before ruleset ${rs.version} finished compiling`);
    }
    const ctx = { ev, t, history: this.history, session: this, available: avail };
    const get = makeFactResolver(ctx);

    const matched = [];
    for (const r of rs.rules) {
      if (!r.ok) continue;
      if (evalCond(r.when, get)) {
        matched.push(r);
        if (r.stop) break;
      }
    }
    let { decision, reasons } = combine(matched, rs.default);
    let note = '';

    if (decision === 'HOLD') {
      const hb = dhakaHourBucket(t);
      const used = this.holdsPerHour.get(hb) || 0;
      if (used >= this.holdCap) {
        decision = 'APPROVE';
        reasons = ['HOLD_CAPACITY_EXCEEDED'];
        note = ' HOLD turned into APPROVE: analyst capacity for this hour is used up.';
      } else {
        this.holdsPerHour.set(hb, used + 1);
      }
    }

    let actions = [];
    if (decision === 'DECLINE' && matched.some((r) => r.decision === 'DECLINE' && r.freeze)) {
      actions = [{ type: 'FREEZE', account_id: acct }];
      this.frozen.add(acct);
    }

    const internalTo = ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' ? ev.counterparty?.account_id : null;
    let bal = avail;
    if (decision === 'APPROVE') {
      bal = sub(avail, amt);
      this.available.set(acct, bal);
      if (internalTo && this.available.has(internalTo)) {
        this.available.set(internalTo, add(this.available.get(internalTo), amt));
        if (internalTo === acct) bal = this.available.get(acct);
      }
    } else if (decision === 'HOLD') {
      bal = sub(avail, amt);
      this.available.set(acct, bal);
      this.holds.set(ev.seq, { acct, amount: amt, internalTo, open: true });
    }

    const facts = {};
    for (const f of rs.echoFacts) facts[f] = get(f);

    const factStr = Object.entries(facts).map(([k, v]) => `${k}=${stringify(v)}`).join(', ');
    const by = matched.length ? `by ${matched.map((r) => r.id).join(', ')}` : 'by default (no rule matched)';
    const explanation = `${decision} ${by} (${reasons.join(', ')}); facts: ${factStr || 'none'}.${note}${actions.length ? ` Account ${acct} frozen.` : ''}`;

    return {
      decision,
      reason_codes: reasons,
      matched_rules: matched.map((r) => r.id),
      actions,
      balance_after: bal,
      facts,
      explanation,
    };
  }
}

// ---------------------------------------------------------------- entry point
const sessions = new Map();

/** Handle one parsed request body. Returns { status, body }. */
export async function handleEvent(ev) {
  const code = validateEvent(ev);
  if (code) return err(400, code);

  let s = sessions.get(ev.session_id);
  if (!s) {
    // A night evicted from memory after long idleness comes back from its journal on demand.
    const entries = journal.loadOne(ev.session_id);
    if (entries && entries.length) s = rebuild(ev.session_id, entries);
  }
  if (!s) {
    if (ev.type !== 'SESSION_START') return err(400, 'UNKNOWN_SESSION');
    s = new Session(ev);
    sessions.set(ev.session_id, s);
  }
  if (MONEY_IN.has(ev.type) || MONEY_OUT.has(ev.type)) {
    if (!s.accounts.has(ev.account_id)) return err(400, 'UNKNOWN_ACCOUNT');
    if (ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' && !s.accounts.has(ev.counterparty.account_id)) {
      return err(400, 'UNKNOWN_ACCOUNT');
    }
  }
  return s.submit(ev);
}

/** Debug: one-line summary of every session. */
export function debugSessions() {
  return [...sessions.values()].map((s) => s.summary());
}

/** Debug: full state of one session (null if unknown). */
export function debugSession(id, recent = 30) {
  const s = sessions.get(id);
  return s ? s.detail(recent) : null;
}

/** Rebuild one session from its journal entries and register it (null if unusable). */
function rebuild(sid, entries) {
  entries.sort((a, b) => a.ev.seq - b.ev.seq);
  if (!entries.length || entries[0].ev.type !== 'SESSION_START') return null;
  try {
    const s = new Session(entries[0].ev);
    let last = 0;
    for (const { ev, res } of entries) {
      if (ev.seq <= last) continue; // never replay a seq twice
      s.replay(ev, res);
      last = ev.seq;
    }
    s.finishReplay();
    sessions.set(sid, s);
    return s;
  } catch (e) {
    log(`restore of ${sid} failed:`, e.message);
    return null;
  }
}

/** Rebuild every journaled session (call once at boot, before listening). */
export function restoreSessions() {
  const t0 = Date.now();
  let n = 0;
  let events = 0;
  for (const { sid, entries } of journal.loadAll()) {
    if (sessions.has(sid)) continue;
    const s = rebuild(sid, entries);
    if (s) {
      n++;
      events += s.history.length;
    }
  }
  if (n) log(`restored ${n} sessions (${events} events) from the journal in ${Date.now() - t0} ms`);
  return { sessions: n, events };
}

/** Remove sessions (memory + journal): { prefix: "JDG-" } or { all: true }. Returns how many. */
export function resetSessions({ prefix, all } = {}) {
  const match = (id) => all === true || (typeof prefix === 'string' && prefix.length > 0 && id.startsWith(prefix));
  let removed = 0;
  for (const [id, s] of sessions) {
    if (!match(id)) continue;
    s.close();
    sessions.delete(id);
    journal.remove(id);
    removed++;
  }
  for (const id of journal.listSessions()) {
    if (match(id) && !sessions.has(id)) {
      journal.remove(id);
      removed++;
    }
  }
  return removed;
}

/** Memory/size numbers for /info. */
export function engineStats() {
  let events = 0;
  let buffered = 0;
  for (const s of sessions.values()) {
    events += s.history.length;
    buffered += s.pending.size;
  }
  return { sessions: sessions.size, events_in_memory: events, buffered_now: buffered, journal: journal.stats() };
}

export function sessionCount() {
  return sessions.size;
}

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.lastActive > SESSION_IDLE_EVICT_MS && s.pending.size === 0) {
      sessions.delete(id); // memory only: the journal stays, and the night is restored if it is asked for again
    }
  }
}, Math.min(10 * 60 * 1000, Math.max(1000, SESSION_IDLE_EVICT_MS))).unref();
