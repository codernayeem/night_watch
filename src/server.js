// HTTP layer: GET /health and POST /decide.
import './env.js';
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { handleEvent, sessionCount, debugSessions, debugSession, restoreSessions, resetSessions, engineStats } from './engine.js';
import { PROVIDER, MODEL, FALLBACK_MODELS, llmStats, cacheSize, debugRules, compileText, parseOutcome } from './compiler.js';
import { VERSION, COMMIT, STARTED_AT } from './version.js';
import { parseJson, stringify, JSON_SOURCE_ACCESS } from './num.js';

function info() {
  return {
    service: 'night-watch',
    version: VERSION,
    commit: COMMIT,
    started_at: STARTED_AT,
    uptime_s: Math.round(process.uptime()),
    node: process.version,
    exact_json_numbers: JSON_SOURCE_ACCESS,
    sessions: sessionCount(),
    memory_mb: { rss: Math.round(process.memoryUsage().rss / 1048576), heap_used: Math.round(process.memoryUsage().heapUsed / 1048576) },
    state: engineStats(),
    debug_enabled: !!process.env.DEBUG_TOKEN,
    compile_cache_rules: cacheSize(),
    llm: {
      provider: PROVIDER,
      model: MODEL,
      fallbacks: FALLBACK_MODELS,
      key_set: !!(process.env.OPEN_ROUTER_API_KEY || process.env.OPENROUTER_API_KEY),
      calls: llmStats.calls,
      failures: llmStats.failures,
      cost_usd: Number(llmStats.costUsd.toFixed(4)),
      avg_ms: Math.round(llmStats.totalMs / Math.max(1, llmStats.calls)),
    },
  };
}

const MAX_BODY = 2 * 1024 * 1024;

// Debug endpoints exist only when DEBUG_TOKEN is set (otherwise they are plain 404s).
// Send the token as "x-debug-token: <token>" or "Authorization: Bearer <token>".
function debugAllowed(req) {
  const want = process.env.DEBUG_TOKEN;
  if (!want) return false;
  const auth = req.headers.authorization || '';
  const got = req.headers['x-debug-token'] || (auth.startsWith('Bearer ') ? auth.slice(7) : '');
  const a = Buffer.from(String(got));
  const b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleDebug(req, res, url) {
  if (url === '/debug/sessions' && req.method === 'GET') return send(res, 200, debugSessions());
  if (url.startsWith('/debug/session/') && req.method === 'GET') {
    const d = debugSession(decodeURIComponent(url.slice('/debug/session/'.length)));
    return d ? send(res, 200, d) : send(res, 404, { error: 'UNKNOWN_SESSION' });
  }
  if (url === '/debug/rules' && req.method === 'GET') return send(res, 200, debugRules());
  if (url === '/debug/reset' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, { error: 'MALFORMED_JSON' });
    }
    if (!body || (body.all !== true && !(typeof body.prefix === 'string' && body.prefix))) return send(res, 400, { error: 'MISSING_FIELD', hint: '{"prefix": "JDG-"} or {"all": true}' });
    return send(res, 200, { removed: resetSessions(body) });
  }
  if (url === '/debug/compile' && req.method === 'POST') {
    let body;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return send(res, 400, { error: 'MALFORMED_JSON' });
    }
    if (!body || typeof body.text !== 'string') return send(res, 400, { error: 'MISSING_FIELD', hint: '{"text": "..."}' });
    const t0 = Date.now();
    const compiled = await compileText(body.text);
    return send(res, 200, { ms: Date.now() - t0, outcome_parse: parseOutcome(body.text), compiled });
  }
  return send(res, 404, { error: 'NOT_FOUND' });
}

function send(res, status, body) {
  const data = stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createServer() {
  return http.createServer(async (req, res) => {
    // Tolerate trailing slashes: /health/ and /decide/ work like /health and /decide.
    const url = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
    try {
      if (url === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
        return send(res, 200, { status: 'ok' });
      }
      if (url === '/decide' && req.method === 'POST') {
        let raw;
        try {
          raw = await readBody(req);
        } catch {
          return send(res, 400, { error: 'MALFORMED_JSON' });
        }
        let ev;
        try {
          ev = parseJson(raw);
        } catch {
          return send(res, 400, { error: 'MALFORMED_JSON' });
        }
        if (ev === null || typeof ev !== 'object' || Array.isArray(ev)) return send(res, 400, { error: 'MALFORMED_JSON' });
        const out = await handleEvent(ev);
        return send(res, out.status, out.body);
      }
      if (url.startsWith('/debug/') && debugAllowed(req)) return await handleDebug(req, res, url);
      if ((url === '/' || url === '/info') && req.method === 'GET') {
        return send(res, 200, info());
      }
      return send(res, 404, { error: 'NOT_FOUND' });
    } catch (e) {
      console.error('request failed:', e);
      if (!res.headersSent) send(res, 500, { error: 'INTERNAL' });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const port = Number(process.env.PORT || 8080);
  restoreSessions(); // rebuild nights that were running before a restart
  const server = createServer();
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.listen(port, '0.0.0.0', () => {
    console.log(`night-watch v${VERSION} (${COMMIT}) listening on :${port} (llm ${PROVIDER} ${MODEL})`);
  });
}
