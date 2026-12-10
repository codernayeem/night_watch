// Replays night files (grader format) against the service and diffs every graded field.
// Usage: node test/replay.js [night.json ...]        (in-process server)
//        BASE_URL=https://... node test/replay.js ... (deployed server)
import fs from 'node:fs';
import path from 'node:path';
import './no-disk-cache.js';
import { createServer } from '../src/server.js';

const files = process.argv.slice(2).length
  ? process.argv.slice(2).flatMap((p) => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter((f) => f.endsWith('.json')).map((f) => path.join(p, f)) : [p]))
  : ['problem_set/Night_Watch_Night_0.json'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let base = process.env.BASE_URL;
  let server;
  if (!base) {
    server = createServer();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  }
  base = base.replace(/\/$/, '');

  let totalChecks = 0;
  let totalFail = 0;
  const runTag = `-r${Date.now().toString(36)}`;
  const copies = Number(process.env.COPIES || 1); // COPIES=20 replays every night 20x in parallel (load test)
  const jobs = [];
  for (let c = 0; c < copies; c++) files.forEach((f, i) => jobs.push(replayNight(base, f, `${runTag}-${i}-${c}`)));
  const results = await Promise.all(jobs);
  for (const r of results) {
    totalChecks += r.checks;
    totalFail += r.fails.length;
    console.log(`\n=== ${r.file} (${r.night}) : ${r.checks - r.fails.length}/${r.checks} checks passed`);
    for (const f of r.fails) console.log('  FAIL', f);
  }
  console.log(`\nTOTAL ${totalChecks - totalFail}/${totalChecks} checks passed`);
  if (server) server.close();
  process.exit(totalFail ? 1 : 0);
}

async function post(base, ev) {
  const t0 = Date.now();
  const res = await fetch(`${base}/decide`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ev) });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { _raw: text };
  }
  return { status: res.status, body, ms: Date.now() - t0 };
}

async function replayNight(base, file, runTag) {
  const night = JSON.parse(fs.readFileSync(file, 'utf8'));
  const deliveries = night.deliveries.map((d) => ({ ...d, event: rewriteSession(d.event, runTag) }));
  const fails = [];
  let checks = 0;

  // Group consecutive deliveries of the same out-of-order block; send them concurrently in wave order.
  const groups = [];
  for (const d of deliveries) {
    const last = groups[groups.length - 1];
    if (d.wave !== 'seq' && last && last.wave === d.wave && last.block === d.block) last.items.push(d);
    else groups.push({ wave: d.wave, block: d.block, items: [d] });
  }
  const oooWaves = (night.waves || []).filter((w) => w.kind === 'ooo');

  for (const g of groups) {
    let order = g.items;
    if (g.wave !== 'seq' && g.items.length > 1) {
      const w = oooWaves[g.block ?? 0];
      if (w && Array.isArray(w.order)) {
        order = [...g.items].sort((a, b) => w.order.indexOf(a.event.seq) - w.order.indexOf(b.event.seq));
      }
    }
    const replies = await Promise.all(
      order.map(async (d, i) => {
        await sleep(i * 50);
        return { d, r: await post(base, d.event) };
      }),
    );
    for (const { d, r } of replies) {
      const label = `seq ${d.event.seq} ${d.event.type}`;
      if (r.ms > 8000) fails.push(`${label}: took ${r.ms} ms (> 8 s)`);
      const c = compare(d, r, label, fails);
      checks += c;
    }
  }
  return { file, night: night.night, checks, fails };
}

function rewriteSession(ev, tag) {
  if (ev && typeof ev === 'object' && typeof ev.session_id === 'string') return { ...ev, session_id: ev.session_id + tag };
  return ev;
}

function compare(d, r, label, fails) {
  let checks = 1;
  if (r.status !== d.status) {
    fails.push(`${label}: status ${r.status} != expected ${d.status} body=${JSON.stringify(r.body)}`);
    return checks;
  }
  const exp = d.body || {};
  if ('error' in exp) {
    checks++;
    if (r.body.error !== exp.error) fails.push(`${label}: error ${r.body.error} != ${exp.error}`);
    return checks;
  }
  for (const k of ['decision', 'reason_codes', 'matched_rules', 'actions', 'balance_after']) {
    if (!(k in exp)) continue;
    checks++;
    if (JSON.stringify(r.body[k] ?? null) !== JSON.stringify(exp[k] ?? null)) {
      fails.push(`${label}: ${k} = ${JSON.stringify(r.body[k])} expected ${JSON.stringify(exp[k])}`);
    }
  }
  if (exp.facts) {
    for (const [k, v] of Object.entries(exp.facts)) {
      checks++;
      const got = r.body.facts ? r.body.facts[k] : undefined;
      if (JSON.stringify(got ?? null) !== JSON.stringify(v)) fails.push(`${label}: facts.${k} = ${JSON.stringify(got)} expected ${JSON.stringify(v)}`);
    }
    for (const k of Object.keys(r.body.facts || {})) {
      if (!(k in exp.facts)) fails.push(`${label}: extra fact ${k} (not expected)`);
    }
  }
  return checks;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
