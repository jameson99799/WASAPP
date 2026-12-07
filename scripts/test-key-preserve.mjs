// Verifies that editing a config with an empty API key keeps the saved key.
const base = 'http://localhost:8787';
const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: 'dev-key' }),
}).then((r) => r.json());
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` };

const created = await fetch(`${base}/api/ai-configs`, {
  method: 'POST', headers,
  body: JSON.stringify({ name: 'key-test', url: 'http://localhost:9911/v1', apiKey: 'secret-xyz', model: 'mock-translate-v1' }),
}).then((r) => r.json());
console.log('created hasKey =', created.hasKey, 'hint =', created.keyHint);

const patched = await fetch(`${base}/api/ai-configs/${created.id}`, {
  method: 'PATCH', headers,
  body: JSON.stringify({ name: 'key-test-2', apiKey: '' }),
}).then((r) => r.json());
console.log('patched(empty key) hasKey =', patched.hasKey, 'hint =', patched.keyHint);

const models = await fetch(`${base}/api/ai/models`, {
  method: 'POST', headers,
  body: JSON.stringify({ configId: created.id }),
}).then((r) => r.json());
console.log('models with stored key =', JSON.stringify(models.models));

await fetch(`${base}/api/ai-configs/${created.id}`, { method: 'DELETE', headers });
const ok = patched.hasKey && Array.isArray(models.models) && models.models.length > 0;
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
