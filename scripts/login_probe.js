// 在受控 Edge 页面上完成手机号+密码登录 (pointhouse)
const http = require('http'); const fs = require('fs');
function httpJson(u) { return new Promise((res, rej) => { http.get(u, (r) => { let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => res(JSON.parse(d))); }).on('error', rej); }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const [port, phone, pwd] = process.argv.slice(2);
  const list = await httpJson(`http://127.0.0.1:${port}/json/list`);
  const page = list.find((t) => t.type === 'page' && /pointhouse\.cn/.test(t.url)) || list.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 1;
  const send = (method, params = {}) => new Promise((resolve) => { const myId = id++; const h = (ev) => { const m = JSON.parse(ev.data); if (m.id === myId) { ws.removeEventListener('message', h); resolve(m); } }; ws.addEventListener('message', h); ws.send(JSON.stringify({ id: myId, method, params })); });
  const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); const v = r.result && r.result.result ? r.result.result.value : JSON.stringify(r).slice(0, 400); return v; };
  // 先清掉旧账号登录态
  await ev(`(() => { localStorage.removeItem('AUTH_TOKEN'); document.cookie = 'auth=; Max-Age=0; path=/'; return 1; })()`);
  await send('Page.navigate', { url: 'https://www.pointhouse.cn/sso/login?redirect=' + encodeURIComponent('/') });
  await sleep(6000);
  console.log('page1:', await ev(`JSON.stringify({ url: location.href, inputs: [...document.querySelectorAll('input')].map(i => ({ name: i.name, id: i.id, type: i.type, ph: i.placeholder, cls: i.className.slice(0, 30) })), tabs: [...document.querySelectorAll('[role=tab]')].map(x => x.innerText), btns: [...document.querySelectorAll('button')].map(b => b.innerText.trim()).filter(Boolean).slice(0, 10) })`));
  ws.close(); process.exit(0);
})();
