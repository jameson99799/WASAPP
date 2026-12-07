// Creates a test OpenWA account pointing at the local mock gateway (idempotent).
const base = process.env.SMOKE_BASE ?? 'http://localhost:8787';
const key = process.env.SMOKE_KEY ?? 'dev-key';
const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }),
}).then((r) => r.json());
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` };
const accounts = await fetch(`${base}/api/accounts`, { headers }).then((r) => r.json());
if (accounts.some((a) => a.provider === 'openwa')) {
  console.log('openwa test account already exists');
} else {
  const acc = await fetch(`${base}/api/accounts`, {
    method: 'POST', headers,
    body: JSON.stringify({
      name: '测试 OpenWA',
      provider: 'openwa',
      config: { baseUrl: 'http://localhost:2790/api', apiKey: 'mock-key' },
    }),
  }).then((r) => r.json());
  console.log('created:', acc.name, acc.id);
}
