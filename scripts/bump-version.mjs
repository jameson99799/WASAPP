import fs from 'node:fs';

for (const p of ['server/package.json', 'web/package.json', 'server/package-lock.json', 'web/package-lock.json']) {
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  j.version = '0.3.0';
  if (j.packages && j.packages['']) j.packages[''].version = '0.3.0';
  fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
}

for (const p of ['server/src/routes.ts', 'web/src/version.ts']) {
  let t = fs.readFileSync(p, 'utf8');
  t = t.replaceAll("0.2.0", "0.3.0");
  fs.writeFileSync(p, t);
}

const g = 'web/android/app/build.gradle';
let gradle = fs.readFileSync(g, 'utf8');
gradle = gradle.replace('versionCode 2', 'versionCode 3').replace('versionName "0.2.0"', 'versionName "0.3.0"');
fs.writeFileSync(g, gradle);

console.log('bumped to 0.3.0');
