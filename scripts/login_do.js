const http = require('http');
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
  const fill = `(function(){
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const p = document.getElementById('phone'), w = document.getElementById('password');
    p.focus(); setter.call(p, ${JSON.stringify(phone)}); p.dispatchEvent(new Event('input', { bubbles: true })); p.dispatchEvent(new Event('change', { bubbles: true }));
    w.focus(); setter.call(w, ${JSON.stringify(pwd)}); w.dispatchEvent(new Event('input', { bubbles: true })); w.dispatchEvent(new Event('change', { bubbles: true }));
    return JSON.stringify({ p: p.value.length, w: w.value.length });
  })()`;
  console.log('fill:', await ev(fill));
  await sleep(500);
  console.log('click:', await ev(`(() => { const b = [...document.querySelectorAll('button')].find(x => /登\\s*录/.test(x.innerText)); if (!b) return 'no btn'; b.click(); return 'clicked'; })()`));
  await sleep(4000);
  console.log('after:', await ev(`JSON.stringify({ url: location.href, tok: (localStorage.getItem('AUTH_TOKEN') || '').length, err: [...document.querySelectorAll('.ant-form-item-explain, .ant-message, .ant-notification')].map(e => (e.innerText||'').trim()).filter(Boolean).slice(0,3) })`));
  ws.close(); process.exit(0);
})();
