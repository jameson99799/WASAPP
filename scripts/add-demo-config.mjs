// Adds the local mock AI config (idempotent), used for demo/testing.
const base = process.env.SMOKE_BASE ?? 'http://localhost:8787';
const key = process.env.SMOKE_KEY ?? 'dev-key';
const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }),
}).then((r) => r.json());
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` };
const configs = await fetch(`${base}/api/ai-configs`, { headers }).then((r) => r.json());
if (configs.some((c) => c.url.includes('9911'))) {
  console.log('mock config already exists');
} else {
  const cfg = await fetch(`${base}/api/ai-configs`, {
    method: 'POST', headers,
    body: JSON.stringify({
      name: '本地 Mock 测试',
      url: 'http://localhost:9911/v1',
      apiKey: 'test-key',
      model: 'mock-translate-v1',
      isDefault: true,
    }),
  }).then((r) => r.json());
  console.log('created:', cfg.name, cfg.id);
}
