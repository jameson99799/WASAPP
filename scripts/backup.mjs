#!/usr/bin/env node
/**
 * Local backup for the CRM data directory.
 *
 *   node scripts/backup.mjs                 # DB only, into server/data/backups
 *   node scripts/backup.mjs --media         # also copy cached media/avatars
 *   node scripts/backup.mjs --out D:\backups --keep 14
 *
 * The database is copied with SQLite's `VACUUM INTO`, which produces a
 * consistent snapshot even while the server keeps writing (WAL). Media cache
 * files are optional because they can be re-downloaded; the database cannot.
 *
 * Schedule it with cron / Task Scheduler, e.g. daily at 03:00:
 *   0 3 * * * cd /home/ubuntu/WASAPP/wa-crm && node scripts/backup.mjs --media --keep 14
 */
import { DatabaseSync } from 'node:sqlite';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith('--') ? args[index + 1] : fallback;
};
const has = (name) => args.includes(`--${name}`);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'server', 'data'));
const dbPath = path.join(dataDir, 'wa-crm.db');
const outDir = path.resolve(flag('out', path.join(dataDir, 'backups')));
const keep = Math.max(1, Number(flag('keep', '7')) || 7);
const withMedia = has('media');

if (!existsSync(dbPath)) {
  console.error(`backup: database not found at ${dbPath} (set DATA_DIR)`);
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const target = path.join(outDir, `wa-crm-${stamp}`);
mkdirSync(target, { recursive: true });

const db = new DatabaseSync(dbPath);
try {
  const escaped = path.join(target, 'wa-crm.db').replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  // A quick integrity check of the snapshot, not only of the live file.
  const check = new DatabaseSync(path.join(target, 'wa-crm.db'), { readOnly: true });
  try {
    const result = check.prepare('PRAGMA quick_check').get();
    if (String(Object.values(result ?? {})[0] ?? '') !== 'ok') throw new Error('snapshot failed quick_check');
  } finally {
    check.close();
  }
} finally {
  db.close();
}

let mediaBytes = 0;
if (withMedia) {
  for (const name of ['media-cache', 'avatar-cache']) {
    const from = path.join(dataDir, name);
    if (!existsSync(from)) continue;
    const to = path.join(target, name);
    cpSync(from, to, { recursive: true });
    mediaBytes += readdirSync(to).reduce((sum, file) => {
      try {
        return sum + statSync(path.join(to, file)).size;
      } catch {
        return sum;
      }
    }, 0);
  }
}

const backups = readdirSync(outDir)
  .filter((name) => /^wa-crm-/.test(name))
  .sort()
  .reverse();
for (const stale of backups.slice(keep)) rmSync(path.join(outDir, stale), { recursive: true, force: true });

const dbBytes = statSync(path.join(target, 'wa-crm.db')).size;
console.log(JSON.stringify({ ok: true, path: target, dbBytes, mediaBytes, kept: Math.min(backups.length, keep) }));
