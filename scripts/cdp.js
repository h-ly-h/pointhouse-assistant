// 通过 CDP 在已打开的受控 Edge 页面里执行一段 JS（从文件读表达式）
// 用法: node cdp.js <port> <expr-file>
const http = require('http');
const fs = require('fs');

function getJson(url) {
  return new Promise((res, rej) => {
    http.get(url, (r) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

(async () => {
  const port = process.argv[2];
  const expr = fs.readFileSync(process.argv[3], 'utf8');
  const list = await getJson(`http://127.0.0.1:${port}/json/list`);
  const page = list.find((t) => t.type === 'page');
  if (!page) { console.log('NO PAGE'); process.exit(1); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 1;
  const send = (method, params = {}) => new Promise((resolve) => {
    const myId = id++;
    const h = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === myId) { ws.removeEventListener('message', h); resolve(m); }
    };
    ws.addEventListener('message', h);
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  const v = r.result && r.result.result ? (r.result.result.value !== undefined ? r.result.result.value : r.result) : r;
  const s = typeof v === 'string' ? v : JSON.stringify(v, null, 1);
  console.log(s.length > 30000 ? s.slice(0, 30000) + '\n...[truncated]' : s);
  ws.close();
  process.exit(0);
})();