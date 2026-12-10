// Append-only event journal so a container restart does not lose the nights in progress.
// One JSONL file per session under DATA_DIR/journal: every processed event with the response it got.
// On boot the engine rebuilds each session from it (see restoreSessions in engine.js).
// Mount DATA_DIR (default /app/data in Docker) as a persistent volume.
import fs from 'node:fs';
import path from 'node:path';
import { stringify, parseJson } from './num.js';

export const DATA_DIR = process.env.DATA_DIR || path.resolve('data');
export const JOURNAL_ON = process.env.JOURNAL !== 'off' && DATA_DIR !== 'off';
const DIR = path.join(DATA_DIR, 'journal');
const fileOf = (sid) => path.join(DIR, `${encodeURIComponent(sid)}.jsonl`);
const log = (...a) => console.log(new Date().toISOString(), '[journal]', ...a);

let dirReady = false;
let errors = 0;

/** Record one processed event and its response (synchronous, ~0.1 ms). */
export function append(sid, ev, res) {
  if (!JOURNAL_ON) return;
  try {
    if (!dirReady) {
      fs.mkdirSync(DIR, { recursive: true });
      dirReady = true;
    }
    fs.appendFileSync(fileOf(sid), `${stringify({ ev, res })}\n`);
  } catch (e) {
    if (errors++ < 5) log('append failed:', e.message);
  }
}

export function remove(sid) {
  if (!JOURNAL_ON) return;
  try {
    fs.unlinkSync(fileOf(sid));
  } catch {
    /* already gone */
  }
}

function readFile(file) {
  const entries = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      entries.push(parseJson(line));
    } catch {
      /* torn write */
    }
  }
  return entries;
}

/** One session's journal entries (null if it has none). */
export function loadOne(sid) {
  if (!JOURNAL_ON) return null;
  try {
    return readFile(fileOf(sid));
  } catch {
    return null;
  }
}

/** Every journaled session: [{ sid, entries: [{ ev, res }] }]. A torn last line (crash mid-write) is skipped. */
export function loadAll() {
  if (!JOURNAL_ON) return [];
  let files = [];
  try {
    files = fs.readdirSync(DIR).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const entries = readFile(path.join(DIR, f));
    out.push({ sid: decodeURIComponent(f.slice(0, -'.jsonl'.length)), entries });
  }
  return out;
}

/** Session ids that have a journal file (for reset by prefix). */
export function listSessions() {
  if (!JOURNAL_ON) return [];
  try {
    return fs.readdirSync(DIR).filter((f) => f.endsWith('.jsonl')).map((f) => decodeURIComponent(f.slice(0, -'.jsonl'.length)));
  } catch {
    return [];
  }
}

export function stats() {
  if (!JOURNAL_ON) return { enabled: false };
  let files = 0;
  let bytes = 0;
  try {
    for (const f of fs.readdirSync(DIR)) {
      files++;
      bytes += fs.statSync(path.join(DIR, f)).size;
    }
  } catch {
    /* no dir yet */
  }
  return { enabled: true, dir: DIR, files, bytes, write_errors: errors };
}
