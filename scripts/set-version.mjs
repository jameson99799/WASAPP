// Usage: node scripts/set-version.mjs 0.3.1
import fs from 'node:fs';

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
  console.error('usage: node scripts/set-version.mjs 0.3.1');
  process.exit(1);
}

for (const p of ['server/package.json', 'web/package.json', 'server/package-lock.json', 'web/package-lock.json']) {
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  j.version = version;
  if (j.packages && j.packages['']) j.packages[''].version = version;
  fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
}

let routes = fs.readFileSync('server/src/routes.ts', 'utf8');
routes = routes.replace(/version: '[^']+'/, `version: '${version}'`);
fs.writeFileSync('server/src/routes.ts', routes);

let appVersion = fs.readFileSync('web/src/version.ts', 'utf8');
appVersion = appVersion.replace(/APP_VERSION = '[^']+'/, `APP_VERSION = '${version}'`);
fs.writeFileSync('web/src/version.ts', appVersion);

const gradlePath = 'web/android/app/build.gradle';
let gradle = fs.readFileSync(gradlePath, 'utf8');
gradle = gradle.replace(/versionCode (\d+)/, (_, n) => `versionCode ${Number(n) + 1}`);
gradle = gradle.replace(/versionName "[^"]+"/, `versionName "${version}"`);
fs.writeFileSync(gradlePath, gradle);

console.log(`version -> ${version}`);
