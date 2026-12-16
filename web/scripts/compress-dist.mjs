// Pre-compress the built web assets (.gz + .br siblings) so @fastify/static's
// preCompressed mode can serve them directly. Static files are streamed by
// the server, so the runtime onSend compression hook cannot reach them; the
// API JSON path keeps using that hook. Runs automatically as part of
// `npm run build` (Docker web stage included). Raw files stay untouched —
// clients without br/gzip support, and the Capacitor APK, use them as before.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, extname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const EXTENSIONS = new Set(['.js', '.css', '.html', '.svg', '.json', '.webmanifest']);
const MIN_BYTES = 1024;

let count = 0;
let saved = 0;
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(full);
    } else if (EXTENSIONS.has(extname(name).toLowerCase()) && stat.size >= MIN_BYTES) {
      const raw = readFileSync(full);
      const gz = zlib.gzipSync(raw, { level: 6 });
      const br = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
      writeFileSync(`${full}.gz`, gz);
      writeFileSync(`${full}.br`, br);
      count += 1;
      saved += raw.length - br.length;
      console.log(`  ${relative(dist, full)} ${raw.length} -> gz ${gz.length} / br ${br.length}`);
    }
  }
};
walk(dist);
console.log(`pre-compressed ${count} files (brotli saves ${saved} bytes vs raw)`);
