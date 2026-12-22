// End-to-end smoke test against a running server.
// 用法: node scripts/smoke-test.mjs [baseUrl] [accessKey]
const base = (process.argv[2] ?? process.env.SMOKE_BASE ?? 'http://localhost:8787').replace(/\/+$/, '');
const key = process.argv[3] ?? process.env.SMOKE_KEY ?? 'dev-key';

let failures = 0;
function check(name, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!ok) failures++;
}

const login = await fetch(`${base}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ key }),
}).then((r) => r.json());
check('login', Boolean(login.token));
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` };

const accounts = await fetch(`${base}/api/accounts`, { headers }).then((r) => r.json());
check('accounts', Array.isArray(accounts) && accounts.length > 0, `${accounts.length} account(s)`);

const convs = await fetch(`${base}/api/conversations`, { headers }).then((r) => r.json());
check('conversations', Array.isArray(convs), `${convs.length} conversation(s)`);

const mockAccount = accounts.find((a) => a.provider === 'mock');
const targetConv = mockAccount ? convs.find((c) => c.accountId === mockAccount.id) : undefined;
if (!mockAccount) {
  console.log('SKIP  mutating send checks (no mock account; refusing to message real customers without --allow-send)');
} else if (!targetConv) {
  console.log('SKIP  mutating send checks (mock account has no conversation)');
} else {
  const waChatId = `${targetConv.contact.waId}@c.us`;
  const before = await fetch(`${base}/api/conversations/${targetConv.id}/messages`, { headers }).then((r) => r.json());
  const sim = await fetch(`${base}/api/dev/simulate`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Smoke test message', waChatId, contactName: targetConv.contact.name }),
  }).then((r) => r.json());
  check('simulate incoming', Boolean(sim.messageId));
  await new Promise((r) => setTimeout(r, 1500));
  const after = await fetch(`${base}/api/conversations/${targetConv.id}/messages`, { headers }).then((r) => r.json());
  check('message stored', after.length === before.length + 1, `${before.length} -> ${after.length}`);

  const sent = await fetch(`${base}/api/conversations/${targetConv.id}/messages`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Smoke test reply' }),
  }).then((r) => r.json());
  check('send message', sent.direction === 'out', sent.id ?? sent.error);
}

const configs = await fetch(`${base}/api/ai-configs`, { headers }).then((r) => r.json());
check('ai-configs', Array.isArray(configs), `${configs.length} config(s)`);
if (configs.length > 0) {
  const t = await fetch(`${base}/api/translate`, {
    method: 'POST', headers, body: JSON.stringify({ text: 'Hello', target: 'zh' }),
  }).then((r) => r.json());
  check('translate', Boolean(t.text), t.text ?? t.error);
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
