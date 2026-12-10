// Bump VERSION on every deploy-worthy change so GET /info shows what is live.
import fs from 'node:fs';

export const VERSION = '1.4.0';
export const STARTED_AT = new Date().toISOString();

/** Git commit of the running build: host-provided env var, else read from .git if present. */
export const COMMIT = (() => {
  const fromEnv = ['COMMIT_SHA', 'GIT_COMMIT', 'SOURCE_COMMIT', 'RAILWAY_GIT_COMMIT_SHA', 'RENDER_GIT_COMMIT', 'VERCEL_GIT_COMMIT_SHA', 'COOLIFY_COMMIT', 'HEROKU_SLUG_COMMIT']
    .map((k) => process.env[k])
    .find(Boolean);
  if (fromEnv) return fromEnv.slice(0, 12);
  try {
    const head = fs.readFileSync('.git/HEAD', 'utf8').trim();
    if (!head.startsWith('ref:')) return head.slice(0, 12);
    const ref = head.slice(5).trim();
    try {
      return fs.readFileSync(`.git/${ref}`, 'utf8').trim().slice(0, 12);
    } catch {
      const packed = fs.readFileSync('.git/packed-refs', 'utf8');
      const line = packed.split('\n').find((l) => l.endsWith(` ${ref}`));
      return line ? line.slice(0, 12) : 'unknown';
    }
  } catch {
    return 'unknown';
  }
})();
