// 本地 mock 的 OpenAI 兼容接口，用于在没有真实 Key 时测试翻译链路。
// 用法: node scripts/mock-ai.mjs   （监听 9911）
import http from 'node:http';

const port = Number(process.env.MOCK_AI_PORT ?? 9911);

const server = http.createServer((req, res) => {
  const url = req.url ?? '';
  if (req.method === 'GET' && url.startsWith('/v1/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'mock-translate-v1' }, { id: 'mock-fast' }] }));
    return;
  }
  if (req.method === 'POST' && url.startsWith('/v1/chat/completions')) {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      let payload = {};
      try {
        payload = JSON.parse(body);
      } catch {}
      const messages = payload.messages ?? [];
      const user = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
      const system = messages.find((m) => m.role === 'system')?.content ?? '';
      const isPing = /reply with the single word ok/i.test(system);
      const content = isPing ? 'OK' : `【mock 译文】${user}`;
      const delay = 220 + Math.random() * 240;
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-mock',
            object: 'chat.completion',
            model: payload.model ?? 'mock-translate-v1',
            choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          }),
        );
      }, delay);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'not found' } }));
});

server.listen(port, () => {
  console.log(`mock AI listening on http://localhost:${port}/v1`);
});
