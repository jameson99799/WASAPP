// Local mock of the OpenWA gateway, for UI/flow testing without a real WhatsApp account.
// 用法: node scripts/mock-openwa.mjs   （监听 2790）
import http from 'node:http';

const port = Number(process.env.MOCK_OPENWA_PORT ?? 2790);
const sessionId = 'sess-mock';

function qrSvg() {
  // fake QR-looking pattern, deterministic
  const n = 25;
  const cell = 8;
  let cells = '';
  let seed = 7;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const on = seed % 100 < 45 || (x < 7 && y < 7) || (x > n - 8 && y < 7) || (x < 7 && y > n - 8);
      if (on) cells += `<rect x="${x * cell}" y="${y * cell}" width="${cell}" height="${cell}"/>`;
    }
  }
  const size = n * cell;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="100%" height="100%" fill="#fff"/><g fill="#111">${cells}</g></svg>`;
}

const server = http.createServer((req, res) => {
  const url = req.url ?? '';
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'POST' && url === '/api/sessions') return json(200, { id: sessionId, status: 'qr_ready' });
  if (req.method === 'POST' && url.endsWith('/start')) return json(200, { status: 'starting' });
  if (req.method === 'GET' && url.endsWith('/qr')) {
    return json(200, { qrCode: `data:image/svg+xml;utf8,${encodeURIComponent(qrSvg())}`, status: 'qr_ready' });
  }
  if (req.method === 'POST' && url.endsWith('/pairing-code')) {
    return json(200, { pairingCode: 'ABCD1234', status: 'qr_ready' });
  }
  if (req.method === 'GET' && url === `/api/sessions/${sessionId}`) return json(200, { id: sessionId, status: 'qr_ready' });
  if (req.method === 'POST' && url.endsWith('/messages/send-text')) return json(200, { id: `mock-${Date.now()}` });
  json(404, { error: 'not found' });
});

server.listen(port, () => console.log(`mock OpenWA listening on http://localhost:${port}/api`));
