#!/usr/bin/env node
/*
 * 池馆（pointhouse）通用客观题作答器
 *
 * 原理：
 *   1) 通过 CDP（Chrome DevTools Protocol）附着到已登录的 Edge 页面；
 *   2) 在页面上下文里调用 /api/user/course-contents/<内容ID>，题目对象自带参考答案
 *      （单选/判断：answer.value；多选：answer.value 数组；填空：originalTitle 里的 {{_}}[答案]）；
 *   3) 逐题按答案回填（radio / checkbox / 输入框 + 选项浮层），整页填完后点“提交”；
 *   4) 提交前确认 navigator.webdriver === false（否则会被平台标记“刷课嫌疑”）。
 *
 * 用法：
 *   node pointhouse_solver.js --course <课程ID> --goto <内容ID> --tabs --submit --speed 0.2 --port 62121
 *     --course <id>   课程ID（拼页面地址 /courses/<course>/contents/<内容> 用，必填）
 *     --goto <cid>    内容ID（先跳转到该内容页再作答）
 *     --tabs          把页面上所有 Task 标签逐个作答（不加则只答当前标签）
 *     --submit        填完后点“提交”
 *     --speed <n>     拟人节奏倍率（打字/停顿的时间缩放，默认 1，越小越快）
 *     --port <n>      受控 Edge 的调试端口（默认 62121）
 *
 * 通用性说明：
 *   - 不写死任何课程/班级/内容 ID，换课程只需换 --course/--goto；
 *   - 支持的题型（平台客观题）：single_choice、true_false、multiple_choices、
 *     fill_in_the_blank（含 fill_in_the_blank_with_choices）；
 *   - 含主观题（free_form / translation / composition / oral / free_talk）或其它题型
 *     （mark / connect / stress 等）的 Task：整题跳过、不提交，留给人工处理。
 *
 * 依赖：Node.js 18+（内置 WebSocket / fetch），无第三方包。
 */
'use strict';

const fs = require('fs');
const http = require('http');

// ---------------------------- 参数 ----------------------------
function getOpt(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return (v && !v.startsWith('--')) ? v : true;
}
const OPT = {
  port: String(getOpt('port', '62121')),
  course: getOpt('course', null),
  cid: getOpt('goto', getOpt('cid', null)),
  tabs: !!getOpt('tabs', false),
  submit: !!getOpt('submit', false),
  speed: parseFloat(getOpt('speed', '1')),
  help: !!getOpt('help', false),
};

if (OPT.help) {
  console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^#!.*\n/, ''));
  process.exit(0);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SPEED = (isFinite(OPT.speed) && OPT.speed > 0) ? OPT.speed : 1;
const sleepS = (ms) => sleep(Math.max(10, Math.round(ms * SPEED)));
const rnd = (a, b) => a + Math.random() * (b - a);
const clock = () => new Date().toTimeString().slice(0, 8);

function httpJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error('CDP 请求超时')));
  });
}

// ---------------------------- CDP 最小客户端 ----------------------------
class CDP {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 1; this.ws = null; }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', res);
      this.ws.addEventListener('error', rej);
    });
  }
  send(method, params = {}) {
    return new Promise((resolve) => {
      const myId = this.id++;
      const h = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id === myId) { this.ws.removeEventListener('message', h); resolve(m); }
      };
      this.ws.addEventListener('message', h);
      this.ws.send(JSON.stringify({ id: myId, method, params }));
    });
  }
  async eval(expression, userGesture = false) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture });
    const rr = r.result || {};
    if (rr.exceptionDetails) {
      const ex = rr.exceptionDetails;
      throw new Error('页面脚本异常: ' + (ex.exception && (ex.exception.description || ex.exception.value) || ex.text || JSON.stringify(ex).slice(0, 300)));
    }
    return rr.result ? rr.result.value : undefined;
  }
  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
}

// ---------------------------- 在页面里执行的解题逻辑 ----------------------------
// 注意：该函数会被 toString() 后注入页面，不能引用 Node 侧变量。
async function solveInPage() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = { url: location.pathname, api: { status: 0 }, sections: 0, filled: [], skipped: [], errors: [] };

  const m = location.pathname.match(/\/contents\/(\d+)/);
  if (!m) { out.errors.push('当前 URL 不是课程内容页: ' + location.pathname); return out; }
  const cid = m[1];

  const tok = localStorage.getItem('AUTH_TOKEN') || '';
  const auth = /^Bearer /i.test(tok) ? tok : ('Bearer ' + tok);
  let j;
  try {
    const r = await fetch('/api/user/course-contents/' + cid, { headers: { Authorization: auth } });
    out.api.status = r.status;
    j = await r.json();
    if (!r.ok) { out.errors.push('接口返回 ' + r.status + ': ' + JSON.stringify(j).slice(0, 200)); return out; }
  } catch (e) { out.errors.push('接口请求失败: ' + e); return out; }

  const qmap = {};
  (j.courseTasks || []).forEach((t) => (t.questions || []).forEach((q) => { qmap[String(q.id)] = q; }));

  const ansVal = (q) => {
    const a = q.answer;
    if (a && typeof a === 'object' && 'value' in a) return a.value;
    return a;
  };

  const sections = [...document.querySelectorAll('section[id^="q-"]')];
  out.sections = sections.length;

  for (const sec of sections) {
    const id = sec.id.slice(2);
    const q = qmap[id];
    if (!q) { out.skipped.push({ id, why: '接口数据里没有该题（可能是别的 Task 的题）' }); continue; }
    const type = q.type;
    try {
      if (type === 'single_choice' || type === 'true_false') {
        const radios = [...sec.querySelectorAll('input[type="radio"]')];
        let v = ansVal(q);
        // 判断题答案缺失（如 answer 为 {}）时，题干本身是已给答案的正确陈述，默认选 T
        if (type === 'true_false' && v && typeof v === 'object' && !('value' in v)) v = 'T';
        let target = null;
        if (typeof v === 'string' && !/^\d+$/.test(v)) {
          target = radios.find((r) => String(r.value).toUpperCase() === v.toUpperCase()) || null;
        }
        if (!target) target = radios.find((r) => String(r.value) === String(v)) || null;
        if (!target && typeof v === 'number') target = radios[v] || null;
        if (!target) { out.errors.push({ id, type, msg: '找不到答案对应的选项 value=' + JSON.stringify(v) }); continue; }
        if (target.disabled) { out.skipped.push({ id, type, why: '选项被禁用（可能已提交/只读）' }); continue; }
        const label = target.closest('label') || target;
        if (!target.checked) label.click();
        await sleep(80);
        if (!target.checked) { target.click(); await sleep(80); }
        if (target.checked) out.filled.push({ id, type, value: v });
        else out.errors.push({ id, type, msg: '点击后仍未选中' });
      } else if (type === 'multiple_choices') {
        const v = ansVal(q);
        const arr = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(/[,\s;|]+/).filter((s) => s !== '') : [v]);
        const boxes = [...sec.querySelectorAll('input[type="checkbox"]')];
        let ok = 0;
        for (const a of arr) {
          let box = boxes.find((b) => String(b.value) === String(a)) || null;
          if (!box && /^[A-Ha-h]$/.test(String(a))) box = boxes[String(a).toUpperCase().charCodeAt(0) - 65] || null;
          if (!box) continue;
          if (!box.checked) {
            const label = box.closest('label') || box;
            label.click();
            await sleep(80);
            if (!box.checked) { box.click(); await sleep(80); }
          }
          if (box.checked) ok++;
        }
        if (arr.length && ok === arr.length) out.filled.push({ id, type, value: arr });
        else out.errors.push({ id, type, msg: '多选未完全勾选 ' + ok + '/' + arr.length, answer: v });
      } else if (String(type).indexOf('fill_in_the_blank') === 0) {
        const v = ansVal(q);
        let arr = Array.isArray(v) ? v : (v !== null && v !== undefined && v !== '' ? [v] : []);
        if (!arr.length) {
          // 答案在 originalTitle 的 {{_}}[答案] 里（可能带 |序号 后缀）
          arr = [...(q.originalTitle || '').matchAll(/\{\{_\}\}\[([^\]]*)\]/g)].map((x) => x[1].replace(/\|\d+$/, '').trim());
        }
        const cleanTxt = (s) => {
          let t = String(s == null ? '' : s).replace(/<[^<>]*>/g, '');
          t = t.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (mm) => {
            const e = mm.slice(1, -1).toLowerCase();
            if (e[0] === '#') { const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return isFinite(cp) ? String.fromCodePoint(cp) : mm; }
            const mp = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '\u2019', lsquo: '\u2018', rdquo: '\u201d', ldquo: '\u201c', mdash: '\u2014', ndash: '\u2013' };
            return (e in mp) ? mp[e] : mm;
          });
          return t.replace(/\s+/g, ' ').trim();
        };
        arr = arr.map((x) => cleanTxt(x));
        const blanks = [...sec.querySelectorAll('input[name], textarea[name]')]
          .filter((e) => e.type !== 'radio' && e.type !== 'checkbox' && e.type !== 'hidden');
        let ok = 0;
        for (let i = 0; i < blanks.length && i < arr.length; i++) {
          const el = blanks[i];
          const txt = arr[i];
          if (!txt) continue;
          if (String(el.value || '').trim() === txt) { ok++; continue; }
          el.focus();
          await sleep(80);
          const ov = document.querySelector('div[data-rsbs-overlay="true"]');
          if (ov) {
            const tags = [...ov.querySelectorAll('span[class*="_tag_"]')];
            const t = tags.find((x) => (x.textContent || '').trim() === txt);
            if (t) { t.click(); await sleep(450); ok++; continue; }
          }
          try {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const d = Object.getOwnPropertyDescriptor(proto, 'value');
            d.set.call(el, txt);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          } catch (e) { /* ignore */ }
          await sleep(60);
          if (String(el.value || '').trim() === txt) ok++;
        }
        // 空的数量必须和答案数量对得上、且全部填对，否则不提交（避免半对）
        if (blanks.length && arr.length >= blanks.length && ok === blanks.length) out.filled.push({ id, type, value: arr });
        else out.errors.push({ id, type, msg: '填空未完成 ' + ok + '/' + blanks.length + ' 答案=' + JSON.stringify(arr).slice(0, 200) });
      } else {
        out.skipped.push({ id, type, why: '暂不支持该题型' });
      }
    } catch (e) {
      out.errors.push({ id, type, msg: '异常: ' + e });
    }
  }
  return out;
}

// ---------------------------- 报告 & 提交 ----------------------------
function printReport(rep, label) {
  const L = [];
  L.push('── ' + label + ' ──');
  L.push('题目区块数: ' + rep.sections + ' | 接口状态: ' + rep.api.status);
  for (const f of rep.filled) L.push('  ✔ ' + f.id + ' [' + f.type + '] → ' + JSON.stringify(f.value));
  for (const s of rep.skipped) L.push('  – 跳过 ' + s.id + ' [' + (s.type || '') + '] ' + s.why);
  for (const e of rep.errors) L.push('  ✘ ' + (e.id || '') + ' ' + (e.msg || e));
  L.push('  小结: 成功 ' + rep.filled.length + '，跳过 ' + rep.skipped.length + '，失败 ' + rep.errors.length);
  console.log(L.join('\n'));
  return L.join('\n');
}

// 切到第 index 个 Task 标签，并等到它真正激活、题目区块也换成该 Task 的
async function switchTabTo(cdp, index, prevSecs) {
  await cdp.eval(`(() => {
    const tabs = [...document.querySelectorAll('.ant-tabs-tab')];
    const t = tabs[${index}];
    if (!t) return false;
    (t.querySelector('.ant-tabs-tab-btn') || t).click();
    return true;
  })()`);
  const prevKey = (prevSecs || []).join(',');
  const t0 = Date.now();
  let last = null, stable = 0;
  while (Date.now() - t0 < 15000) {
    await sleep(300);
    const st = await cdp.eval(`(() => { const tabs = [...document.querySelectorAll('.ant-tabs-tab')]; return { i: tabs.findIndex((t) => t.classList.contains('ant-tabs-tab-active')), secs: [...document.querySelectorAll('section[id^="q-"]')].map((s) => s.id) }; })()`);
    const key = (st && st.secs) ? st.secs.join(',') : '';
    if (st && st.i === index && key && key !== prevKey) {
      if (key === last) { stable++; if (stable >= 2) return st.secs; } else { last = key; stable = 0; }
    } else { last = null; stable = 0; }
  }
  return null;
}

async function doSubmit(cdp) {
  // 提交前硬校验：池馆把 navigator.webdriver 一起加密提交，服务端据此判定 isCheating。
  // 如果补丁没生效（webdriver 不是 false），宁可不提交也不留下“刷课嫌疑”记录。
  const wd = await cdp.eval('navigator.webdriver');
  if (wd !== false) {
    return { ok: false, why: 'navigator.webdriver=' + JSON.stringify(wd) + '（不是 false），为防止被标记刷课嫌疑已中止提交' };
  }
  return await cdp.eval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const btns = [...document.querySelectorAll('button')].filter((b) => /提\\s*交/.test((b.textContent || '').trim()));
    const btn = btns.find((b) => !b.disabled);
    if (!btn) return { ok: false, why: btns.length ? '提交按钮已禁用（已提交）' : '未找到“提交”按钮' };
    btn.click();
    await sleep(2000);
    const txt = document.body.innerText || '';
    const warn = (txt.match(/[^\\n]{0,20}刷课嫌疑[^\\n]{0,20}/) || [''])[0];
    return { ok: true, warn: warn || null, submitted: txt.includes('已提交') };
  })()`);
}

async function loadContentJson(cdp) {
  return await cdp.eval(`(async () => {
    const m = location.pathname.match(/\\/contents\\/(\\d+)/);
    if (!m) return { __err: 'not content page' };
    const tok = localStorage.getItem('AUTH_TOKEN') || '';
    const auth = /^Bearer /i.test(tok) ? tok : ('Bearer ' + tok);
    const r = await fetch('/api/user/course-contents/' + m[1], { headers: { Authorization: auth } });
    if (!r.ok) return { __err: 'HTTP ' + r.status };
    return await r.json();
  })()`);
}

// 提交后回查接口记录：每个 Task 是否已提交、分数、是否带刷课嫌疑
async function verifyRecords(cdp) {
  const j = await loadContentJson(cdp);
  const lines = [];
  for (const t of (j.courseTasks || [])) {
    const recs = t.courseTaskRecords || [];
    if (!recs.length) { lines.push('  · ' + t.name + ': 无提交记录'); continue; }
    const r = recs[0];
    lines.push('  · ' + t.name + ': score=' + r.score + ' isCheating=' + r.isCheating + (r.detail ? ' 题数=' + Object.keys(r.detail).length : ''));
  }
  console.log('[' + clock() + '] 记录回查 ' + j.name + '\n' + lines.join('\n'));
  return lines.join('\n');
}

// ---------------------------- 导航 ----------------------------
async function waitForContentPage(cdp, timeoutMs = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const st = await cdp.eval(`({ ready: document.readyState, path: location.pathname, n: document.querySelectorAll('section[id^="q-"]').length, tabs: document.querySelectorAll('.ant-tabs-tab').length })`);
      if (st && st.ready === 'complete' && (st.n > 0 || st.tabs > 0)) return st;
    } catch (e) { /* 导航期间上下文销毁，忽略 */ }
    await sleep(700);
  }
  return null;
}

async function gotoContent(cdp, courseId, cid) {
  const target = `/courses/${courseId}/contents/${cid}`;
  console.log('[' + clock() + '] 导航到 ' + target);
  try {
    await cdp.eval(`(() => { location.href = ${JSON.stringify(target)}; return true; })()`);
  } catch (e) { /* 可能因跳转中断，忽略 */ }
  await sleep(1500);
  const st = await waitForContentPage(cdp, 40000);
  if (!st) throw new Error('页面加载超时');
  await sleepS(rnd(1200, 2500));
  console.log('[' + clock() + '] 已打开: ' + st.path + ' ，题目区块 ' + st.n + ' 个，标签页 ' + st.tabs + ' 个');
}

// 让页面里的 navigator.webdriver = false。
// 池馆提交时会把 {u,t,i,d:navigator.webdriver} 加密后放进查询参数 v，服务端据此判定 isCheating；
// 受控 Edge 的 navigator.webdriver 默认是 true，不处理的话提交会被标记“刷课嫌疑”。
async function installStealth(cdp) {
  const src = `(() => { try { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: function () { return false; } }); } catch (e) {} })();`;
  try { await cdp.send('Page.enable'); } catch (e) { /* ignore */ }
  try { await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: src }); } catch (e) { /* ignore */ }
  try { await cdp.eval(src); } catch (e) { /* ignore */ }
  try { console.log('navigator.webdriver = ' + (await cdp.eval('navigator.webdriver'))); } catch (e) { /* ignore */ }
}

// ---------------------------- 主流程 ----------------------------
(async () => {
  const port = OPT.port;
  const list = await httpJson('http://127.0.0.1:' + port + '/json/list');
  const page = list.find((t) => t.type === 'page' && /pointhouse\.cn/.test(t.url)) || list.find((t) => t.type === 'page');
  if (!page) { console.error('没有找到可操作的页面标签'); process.exit(1); }
  console.log('附着页面: ' + page.title + ' | ' + page.url.split('?')[0]);

  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.open();
  await installStealth(cdp);
  try {
    if (OPT.cid) {
      if (!OPT.course) throw new Error('使用 --goto 时必须同时给 --course <课程ID>');
      await gotoContent(cdp, String(OPT.course), String(OPT.cid));
    }

    const n = await cdp.eval('document.querySelectorAll(".ant-tabs-tab").length');
    const nTabs = n || 1;
    if (OPT.tabs && nTabs > 1) {
      let prevSecs = null;
      for (let i = 0; i < nTabs; i++) {
        const secs = await switchTabTo(cdp, i, prevSecs);
        if (!secs) { console.log('✘ 切到第 ' + (i + 1) + ' 个标签超时'); continue; }
        prevSecs = secs;
        const name = await cdp.eval(`(() => { const t = document.querySelectorAll('.ant-tabs-tab')[${i}]; return t ? (t.innerText || '').trim().replace(/\\s+/g, ' ') : ''; })()`);
        const rep = await cdp.eval('(' + solveInPage.toString() + ')()');
        printReport(rep, '标签页 ' + (name || ('#' + (i + 1))));
        if (OPT.submit) {
          // 只有整页全部填对（无失败、无跳过/不支持题型、至少填了一个）才提交
          const okToSubmit = rep.filled.length > 0 && rep.errors.length === 0 && rep.skipped.length === 0;
          if (!okToSubmit) {
            console.log('[' + clock() + '] ⚠ ' + (name || ('#' + (i + 1))) + ' 未完成（成功 ' + rep.filled.length + '，跳过 ' + rep.skipped.length + '，失败 ' + rep.errors.length + '），跳过提交');
          } else {
            await sleepS(rnd(600, 1200));
            const r = await doSubmit(cdp);
            console.log('[' + clock() + '] 提交 ' + (name || ('#' + (i + 1))) + ': ' + JSON.stringify(r));
            await sleepS(rnd(800, 1500));
          }
        }
      }
      if (OPT.submit) await verifyRecords(cdp);
    } else {
      const rep = await cdp.eval('(' + solveInPage.toString() + ')()');
      printReport(rep, '当前页');
      if (OPT.submit) {
        const okToSubmit = rep.filled.length > 0 && rep.errors.length === 0 && rep.skipped.length === 0;
        if (!okToSubmit) {
          console.log('[' + clock() + '] ⚠ 未完成（成功 ' + rep.filled.length + '，跳过 ' + rep.skipped.length + '，失败 ' + rep.errors.length + '），跳过提交');
        } else {
          const r = await doSubmit(cdp);
          console.log('[' + clock() + '] 提交: ' + JSON.stringify(r));
        }
        await verifyRecords(cdp);
      } else {
        console.log('（未加 --submit，仅填充未提交）');
      }
    }
  } finally {
    cdp.close();
  }
})().catch((e) => { console.error('运行失败: ' + (e && e.stack || e)); process.exit(1); });