// 看门狗：保持页面处于"可见/聚焦"状态，避免后台节流（Intensive wake up throttling）把页面内定时器降到每分钟一次导致卡死
// 用法: node page_keeper.js 62121
// 启动后把自己的 pid 写入同目录 keeper.pid，供界面程序判断是否已在运行 / 退出时关闭
const http = require('http');
const fs = require('fs');
const path = require('path');
const port = process.argv[2] || '62121';
const pidFile = path.join(__dirname, 'keeper.pid');

try { fs.writeFileSync(pidFile, String(process.pid)); } catch (e) { /* ignore */ }
function cleanupPid() {
  try {
    if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(pidFile);
  } catch (e) { /* ignore */ }
}
process.on('exit', cleanupPid);
process.on('SIGINT', () => { cleanupPid(); process.exit(0); });
process.on('SIGTERM', () => { cleanupPid(); process.exit(0); });

function getJson(url) {
  return new Promise((res, rej) => {
    const req = http.get(url, (r) => { let d = ''; r.on('data', (c) => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } }); });
    req.on('error', rej);
    req.setTimeout(3000, () => { req.destroy(new Error('timeout')); });
  });
}

async function runOnce() {
  const list = await getJson(`http://127.0.0.1:${port}/json/list`);
  const page = list.find((t) => t.type === 'page' && /pointhouse\.cn/.test(t.url)) || list.find((t) => t.type === 'page');
  if (!page) return;
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  let id = 1;
  const pending = new Map();
  let closed = false;
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  ws.addEventListener('close', () => { closed = true; });
  const send = (method, params = {}, to = 4000) => new Promise((resolve) => {
    const myId = id++;
    const t = setTimeout(() => { pending.delete(myId); resolve(null); }, to);
    pending.set(myId, (m) => { clearTimeout(t); resolve(m); });
    try { ws.send(JSON.stringify({ id: myId, method, params })); } catch (e) { clearTimeout(t); resolve(null); }
  });
  while (!closed) {
    await send('Page.setWebLifecycleState', { state: 'active' });
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await new Promise((r) => setTimeout(r, 2000));
  }
}

(async () => {
  for (;;) {
    try { await runOnce(); } catch (e) { /* ignore */ }
    await new Promise((r) => setTimeout(r, 1500));
  }
})();