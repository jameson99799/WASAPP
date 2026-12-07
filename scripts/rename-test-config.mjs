// One-off: rename the local test AI config with proper UTF-8.
const base = 'http://localhost:8787';
const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ key: 'dev-key' }),
}).then((r) => r.json());
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` };
const configs = await fetch(`${base}/api/ai-configs`, { headers }).then((r) => r.json());
for (const c of configs) {
  if (c.url.includes('9911')) {
    const updated = await fetch(`${base}/api/ai-configs/${c.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ name: '本地 Mock 测试' }),
    }).then((r) => r.json());
    console.log('renamed:', updated.name, updated.id);
  }
}
