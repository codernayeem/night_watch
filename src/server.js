// HTTP layer: GET /health and POST /decide.
import './env.js';
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { handleEvent, sessionCount } from './engine.js';
import { PROVIDER, MODEL, llmStats } from './compiler.js';

const MAX_BODY = 2 * 1024 * 1024;

function send(res, status, body) {
  const data = JSON.stringify(body);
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
          ev = JSON.parse(raw);
        } catch {
          return send(res, 400, { error: 'MALFORMED_JSON' });
        }
        if (ev === null || typeof ev !== 'object' || Array.isArray(ev)) return send(res, 400, { error: 'MALFORMED_JSON' });
        const out = await handleEvent(ev);
        return send(res, out.status, out.body);
      }
      if (url === '/' && req.method === 'GET') {
        return send(res, 200, { service: 'night-watch', sessions: sessionCount(), llm: { provider: PROVIDER, model: MODEL, ...llmStats } });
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
  const server = createServer();
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.listen(port, '0.0.0.0', () => {
    console.log(`night-watch listening on :${port} (llm provider ${PROVIDER}, model ${MODEL})`);
  });
}
