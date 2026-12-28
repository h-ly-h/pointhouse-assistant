/* 池馆答题助手（通用版）· 本地服务
 * 用法: node ui/server.js   （一般由 启动池馆答题助手.vbs 启动）
 * 页面: http://127.0.0.1:8899/
 *
 * 流程：输入手机号+密码 → 自动启动受控 Edge（带防节流参数）→ 登录
 *       → 摸底：自动发现「我加入的班级 → 课程 → 内容 → Task」（不写死任何课程/班级/内容 ID）
 *       → 对「未提交且平台自带答案的客观题 Task」逐内容自动作答并提交
 *       → 扫描结果 → 对漏掉的客观题自动补跑（最多 2 轮）→ 展示结果
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const LOGS = path.join(ROOT, 'logs');
const PROFILE = path.join(ROOT, 'edge-profile');
const NODE = process.execPath;
const CDP_PORT = 62121;
const UI_PORT = Number(process.env.PT_UI_PORT || 8899);
const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const EDGE = EDGE_CANDIDATES.find((p) => fs.existsSync(p));
const KEEPER = path.join(SCRIPTS, 'page_keeper.js');
const KEEPER_PID = path.join(SCRIPTS, 'keeper.pid');
const CDP_JS = path.join(SCRIPTS, 'cdp.js');
const SURVEY_JS = path.join(SCRIPTS, 'survey.js');

try { fs.mkdirSync(LOGS, { recursive: true }); } catch (e) { /* ignore */ }

// ---------------------------- 状态 ----------------------------
const state = {
  running: false,
  stopping: false,
  phase: 'idle', // idle | preparing | survey | answering | rescan | repair | done | stopped | error
  seq: 0,
  log: [],
  cur: 0, total: 0,          // 进度：已处理内容 / 待处理内容
  account: null,
  result: null,              // { totalTasks, ok100, not100[], noRec[], notAuto[], cheat[] }
  error: null,
  startedAt: null,
  finishedAt: null,
  child: null,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, '0');
const hhmmss = () => { const d = new Date(); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
const stampNow = () => { const d = new Date(); return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`; };

const serverLogFile = path.join(LOGS, 'server.log');
function slog(text) {
  try { fs.appendFileSync(serverLogFile, `[${new Date().toISOString()}] ${text}\n`); } catch (e) { /* ignore */ }
}

function log(text, kind = 'info') {
  const entry = { i: state.seq++, t: hhmmss(), text: String(text).slice(0, 500), k: kind };
  state.log.push(entry);
  if (state.log.length > 3000) state.log.splice(0, state.log.length - 3000);
  console.log(`[${entry.t}] ${entry.text}`);
}

function killTree(pid) {
  if (!pid) return;
  try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) { /* ignore */ }
}

// ---------------------------- Edge / Keeper ----------------------------
async function cdpUp(timeoutMs = 900) {
  try {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch (e) { return false; }
}

function keeperPid() {
  try {
    const pid = parseInt(fs.readFileSync(KEEPER_PID, 'utf8').trim(), 10);
    if (!pid) return 0;
    process.kill(pid, 0);
    return pid;
  } catch (e) { return 0; }
}

async function ensureEdge() {
  if (await cdpUp()) { log('受控 Edge 已在运行（62121 端口正常）', 'dim'); return; }
  if (!EDGE) throw new Error('找不到 Microsoft Edge（msedge.exe）');
  log('启动受控 Edge …', 'info');
  const args = [
    `--user-data-dir=${PROFILE}`,
    `--remote-debugging-port=${CDP_PORT}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--start-maximized',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion',
    'https://www.pointhouse.cn/',
  ];
  const child = spawn(EDGE, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  for (let i = 0; i < 80; i++) {
    await sleep(500);
    if (await cdpUp()) { log('受控 Edge 已启动', 'ok'); await sleep(1200); return; }
  }
  throw new Error('受控 Edge 启动超时（62121 端口没起来）');
}

async function ensureKeeper() {
  if (keeperPid()) { log('页面保活看门狗已在运行', 'dim'); return; }
  const child = spawn(NODE, [KEEPER, String(CDP_PORT)], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  await sleep(600);
  if (keeperPid()) log('页面保活看门狗已启动', 'dim');
  else log('⚠ 页面保活看门狗没起来（不影响运行，但窗口被遮住时可能变慢）', 'warn');
}

async function closeEdge() {
  try {
    const v = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(1500) })).json();
    const ws = new WebSocket(v.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); setTimeout(rej, 2500); });
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await sleep(1000);
  } catch (e) { /* Edge 本来就没开 */ }
}

// ---------------------------- 子进程执行 ----------------------------
function runChild(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let out = '';
    let last = Date.now();
    let stalled = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd: ROOT, windowsHide: true, env: Object.assign({}, process.env) });
    } catch (e) {
      resolve({ code: -1, out: String(e), stalled: false });
      return;
    }
    state.child = child;
    const onData = (buf) => {
      const s = buf.toString('utf8');
      out += s;
      last = Date.now();
      if (opts.file) { try { fs.appendFileSync(opts.file, s); } catch (e) { /* ignore */ } }
      if (opts.onLine) {
        for (const l of s.split(/\r?\n/)) {
          const t = l.trim();
          if (t) opts.onLine(t);
        }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timeoutMs = opts.timeoutMs || 240000;
    const timer = setInterval(() => {
      if (Date.now() - last > timeoutMs) {
        stalled = true;
        clearInterval(timer);
        killTree(child.pid);
      }
    }, 4000);
    child.on('close', (code) => {
      clearInterval(timer);
      if (state.child === child) state.child = null;
      resolve({ code, out, stalled });
    });
    child.on('error', (e) => {
      clearInterval(timer);
      if (state.child === child) state.child = null;
      resolve({ code: -1, out: out + '\n' + String(e), stalled: false });
    });
  });
}

const short = (s, n = 150) => (s.length > n ? s.slice(0, n) + '…' : s);

// 只把关键行推到界面日志
const pickSolver = (l) => {
  if (/^小结/.test(l) && /失败\s*0/.test(l)) return; // “小结: 成功 0，跳过 2，失败 0”这类无信息量的行不推
  if (/提交|记录回查|score=|⚠|✘|异常|超时|失败|Error|没有可用答案/.test(l)) {
    if (/– 跳过|skip/i.test(l)) return;
    log('  ' + short(l.replace(/^\[[\d:]+\]\s*/, ''), 160), /✘|⚠|失败|Error/.test(l) ? 'warn' : 'dim');
  }
};

// ---------------------------- 摸底 / 结果汇总 ----------------------------
async function survey() {
  const r = await runChild(NODE, [SURVEY_JS, String(CDP_PORT)], { timeoutMs: 240000 });
  const txt = (r.out || '').trim();
  let j = null;
  try { j = JSON.parse(txt); } catch (e) {
    const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
    if (a >= 0 && b > a) { try { j = JSON.parse(txt.slice(a, b + 1)); } catch (e2) { /* ignore */ } }
  }
  if (!j || !j.ok || !Array.isArray(j.contents)) throw new Error('摸底失败：' + short((j && j.error) || txt, 200));
  return j;
}

function summarize(sv) {
  const res = { totalTasks: 0, ok100: 0, not100: [], noRec: [], notAuto: [], cheat: [] };
  for (const c of sv.contents) {
    for (const t of c.tasks) {
      res.totalTasks++;
      const label = c.cid + '|' + t.id + ':' + t.name;
      if (t.done) {
        if (t.cheat) res.cheat.push(label + '|score=' + t.score);
        if (t.score === 100 && !t.cheat) res.ok100++;
        if (t.score !== 100) res.not100.push(label + '|score=' + t.score);
      } else if (t.canAuto) {
        res.noRec.push(label);
      } else {
        res.notAuto.push(label + ' [' + Object.keys(t.types || {}).join(',') + ']');
      }
    }
  }
  return res;
}

// 还有哪些内容有待做的客观题（返回 survey 里的 content 对象列表）
function pendingContents(sv) {
  const out = [];
  for (const c of sv.contents) {
    const need = c.tasks.some((t) => !t.done && t.canAuto);
    if (need) out.push(c);
  }
  return out;
}

// ---------------------------- 主流程 ----------------------------
async function flow(phone, pwd) {
  state.running = true; state.stopping = false; state.error = null; state.result = null;
  state.phase = 'preparing'; state.startedAt = Date.now(); state.finishedAt = null;
  state.cur = 0; state.total = 0; state.account = null;
  const stamp = stampNow();
  const logAns = path.join(LOGS, `answer_${stamp}.log`);
  let ok = false;
  try {
    log('════════ 开始处理账号 ' + phone.slice(0, 3) + '****' + phone.slice(-4) + ' ════════', 'step');

    // 1. 环境
    log('① 检查受控 Edge 与页面保活 …', 'step');
    await ensureEdge();
    await ensureKeeper();
    if (state.stopping) throw new Error('已手动停止');

    // 2. 登录（最多试 3 次）
    log('② 登录中 …', 'step');
    let logged = false;
    for (let attempt = 1; attempt <= 3 && !logged && !state.stopping; attempt++) {
      await runChild(NODE, [path.join(SCRIPTS, 'login_probe.js'), String(CDP_PORT)], { timeoutMs: 60000 });
      await sleep(1500);
      const r = await runChild(NODE, [path.join(SCRIPTS, 'login_do.js'), String(CDP_PORT), phone, pwd], { timeoutMs: 60000 });
      const m = r.out.match(/after:\s*(\{.*\})/);
      let after = null; try { after = m ? JSON.parse(m[1]) : null; } catch (e) { /* ignore */ }
      if (after && after.tok > 50) { logged = true; log('登录成功', 'ok'); break; }
      log(`第 ${attempt} 次登录未成功${attempt < 3 ? '，重试…' : ''}`, 'warn');
      await sleep(2000);
    }
    if (state.stopping) throw new Error('已手动停止');
    if (!logged) throw new Error('登录失败：账号或密码不对，或登录页没加载出来');
    await sleep(1500);

    // 3. 摸底：发现 班级 → 课程 → 内容 → Task
    state.phase = 'survey';
    log('③ 摸底：读取我加入的班级 / 课程 / 内容 …', 'step');
    let sv = await survey();
    if (state.stopping) throw new Error('已手动停止');
    state.account = { id: sv.me.id, name: sv.me.name, studentId: sv.me.studentId, phone };
    log(`当前账号：${sv.me.name}（学号 ${sv.me.studentId || '—'}）`, 'ok');
    let res = summarize(sv);
    let pend = pendingContents(sv);
    log(`摸底完成：${sv.classrooms} 个班级 / ${sv.courses} 门课程 / ${sv.contents.length} 个内容 / ${res.totalTasks} 个 Task`, 'info');
    log(`  已满分 ${res.ok100} ｜ 低于100 ${res.not100.length} ｜ 可自动作答待做 ${res.noRec.length} 个 Task（${pend.length} 个内容）｜ 不能自动作答 ${res.notAuto.length} 个（主观题/无参考答案/不支持题型）`, 'info');
    if (!sv.contents.length) throw new Error('没有发现任何可访问的课程内容：请确认该账号已加入班级并等老师通过');

    // 4. 逐内容自动作答（只做未提交且可自动作答的）
    state.total = pend.length; state.cur = 0;
    if (pend.length) {
      state.phase = 'answering';
      log(`④ 开始自动作答：${pend.length} 个内容待处理`, 'step');
      for (let i = 0; i < pend.length; i++) {
        if (state.stopping) break;
        const c = pend[i];
        state.cur = i + 1;
        log(`[${i + 1}/${pend.length}] 内容 ${c.cid}（${c.name}）课程 ${c.courseId}`, 'dim');
        try { fs.appendFileSync(logAns, `===== content ${c.cid} (course ${c.courseId}) @ ${hhmmss()} =====\n`); } catch (e) { /* ignore */ }
        const r = await runChild(NODE, [path.join(ROOT, 'pointhouse_solver.js'), '--course', String(c.courseId), '--goto', String(c.cid), '--tabs', '--submit', '--speed', '0.2', '--port', String(CDP_PORT)], { timeoutMs: 180000, file: logAns, onLine: pickSolver });
        if (r.stalled) log(`⚠ 内容 ${c.cid} 长时间无响应，已终止并跳过`, 'warn');
        await sleep(300);
      }
      if (state.stopping) throw new Error('已手动停止');
      log('自动作答一轮结束', 'ok');
    } else {
      log('④ 没有需要自动作答的内容（客观题都已提交，或剩下的都是不能自动作答的题）', 'dim');
    }

    // 5. 重新摸底 → 结果
    state.phase = 'rescan';
    log('⑤ 扫描结果 …', 'step');
    sv = await survey();
    res = summarize(sv);
    log(`扫描：Task ${res.totalTasks}，满分 ${res.ok100}，低于100 ${res.not100.length}，客观题未做 ${res.noRec.length}，不能自动作答 ${res.notAuto.length}，刷课嫌疑 ${res.cheat.length}`, 'ok');

    // 6. 对漏掉的客观题再补跑（最多 2 轮）
    for (let pass = 1; pass <= 2; pass++) {
      if (state.stopping) break;
      const again = pendingContents(sv);
      if (!again.length) break;
      state.phase = 'repair';
      log(`⑥ 还有 ${again.length} 个内容的客观题没拿下，第 ${pass} 轮补跑 …`, 'step');
      state.total = again.length; state.cur = 0;
      for (let i = 0; i < again.length; i++) {
        if (state.stopping) break;
        const c = again[i];
        state.cur = i + 1;
        log(`  ↻ ${c.cid}（${c.name}）`, 'dim');
        const r = await runChild(NODE, [path.join(ROOT, 'pointhouse_solver.js'), '--course', String(c.courseId), '--goto', String(c.cid), '--tabs', '--submit', '--speed', '0.2', '--port', String(CDP_PORT)], { timeoutMs: 180000, file: logAns, onLine: pickSolver });
        if (r.stalled) log(`⚠ 内容 ${c.cid} 长时间无响应，已终止并跳过`, 'warn');
      }
      if (state.stopping) throw new Error('已手动停止');
      state.phase = 'rescan';
      log('  补跑后重新扫描 …', 'step');
      sv = await survey();
      res = summarize(sv);
      log(`扫描：Task ${res.totalTasks}，满分 ${res.ok100}，低于100 ${res.not100.length}，客观题未做 ${res.noRec.length}，不能自动作答 ${res.notAuto.length}，刷课嫌疑 ${res.cheat.length}`, 'ok');
    }
    if (state.stopping) throw new Error('已手动停止');

    state.result = res;
    ok = true;
    const doneObj = res.not100.length === 0 && res.noRec.length === 0 && res.cheat.length === 0;
    if (doneObj) {
      log(`★ 客观题全部完成：${res.totalTasks} 个 Task 中 ${res.ok100} 个满分` + (res.notAuto.length ? `；另有 ${res.notAuto.length} 个含主观题/无参考答案/不支持题型的 Task 未作答，需手动完成` : ''), 'ok');
    } else {
      log('完成，但仍有待处理项（见下方扫描结果）', 'warn');
    }
  } catch (e) {
    state.error = String((e && e.message) || e);
    log((state.stopping ? '■ ' : '✖ ') + state.error, state.stopping ? 'warn' : 'err');
  } finally {
    state.running = false; state.stopping = false; state.finishedAt = Date.now();
    state.phase = ok ? 'done' : (state.error === '已手动停止' ? 'stopped' : 'error');
  }
}

// ---------------------------- HTTP ----------------------------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 10000) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

async function buildStatus() {
  const edge = await cdpUp(700);
  const keeper = !!keeperPid();
  return {
    ok: true,
    running: state.running, stopping: state.stopping, phase: state.phase,
    cur: state.cur, total: state.total,
    account: state.account, result: state.result, error: state.error,
    startedAt: state.startedAt, finishedAt: state.finishedAt,
    edge, keeper, seq: state.seq, uiPort: UI_PORT, pid: process.pid,
  };
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(path.join(__dirname, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (req.method === 'GET' && p === '/api/status') {
      sendJson(res, 200, await buildStatus());
      return;
    }
    if (req.method === 'GET' && p === '/api/logs') {
      const since = parseInt(u.searchParams.get('since') || '0', 10) || 0;
      const lines = state.log.filter((x) => x.i >= since);
      sendJson(res, 200, { ok: true, seq: state.seq, lines });
      return;
    }
    if (req.method === 'POST' && p === '/api/start') {
      const b = await readBody(req);
      const phone = String(b.phone || '').trim();
      const pwd = String(b.pwd || '');
      if (!/^1\d{10}$/.test(phone)) { sendJson(res, 400, { ok: false, msg: '手机号格式不对（应为 11 位数字）' }); return; }
      if (!pwd) { sendJson(res, 400, { ok: false, msg: '请输入密码' }); return; }
      if (state.running) { sendJson(res, 409, { ok: false, msg: '已有账号正在运行中，请先等待结束或点“停止”' }); return; }
      flow(phone, pwd); // 异步跑，不等待
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && p === '/api/stop') {
      if (!state.running) { sendJson(res, 200, { ok: true, msg: '当前没有在运行' }); return; }
      state.stopping = true;
      log('收到停止指令，正在中止当前步骤 …', 'warn');
      if (state.child) killTree(state.child.pid);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && p === '/api/scan') {
      if (state.running) { sendJson(res, 409, { ok: false, msg: '正在运行中，结束后会自动扫描' }); return; }
      (async () => {
        try {
          state.phase = 'rescan'; log('手动扫描当前账号进度 …', 'step');
          const sv = await survey();
          const r = summarize(sv);
          state.account = state.account || { id: sv.me.id, name: sv.me.name, studentId: sv.me.studentId, phone: '' };
          state.result = r;
          log(`扫描：Task ${r.totalTasks}，满分 ${r.ok100}，低于100 ${r.not100.length}，客观题未做 ${r.noRec.length}，不能自动作答 ${r.notAuto.length}，刷课嫌疑 ${r.cheat.length}`, 'ok');
          state.phase = 'idle';
        } catch (e) {
          log('✖ 扫描失败：' + ((e && e.message) || e), 'err');
          state.phase = 'error'; state.error = String((e && e.message) || e);
        }
      })();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && p === '/api/shutdown') {
      sendJson(res, 200, { ok: true });
      setTimeout(async () => {
        try {
          state.stopping = true;
          if (state.child) killTree(state.child.pid);
          await sleep(300);
          await closeEdge();
          const kp = keeperPid();
          if (kp) { killTree(kp); try { fs.unlinkSync(KEEPER_PID); } catch (e) { /* ignore */ } }
        } catch (e) { slog('shutdown error ' + e); }
        process.exit(0);
      }, 200);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  } catch (e) {
    slog('http error ' + (e && e.stack || e));
    try { sendJson(res, 500, { ok: false, msg: String((e && e.message) || e) }); } catch (e2) { /* ignore */ }
  }
});

server.on('error', (e) => {
  slog('server error ' + (e && e.code || e));
  if (e && e.code === 'EADDRINUSE') {
    console.error('端口 ' + UI_PORT + ' 已被占用（程序可能已经在运行），直接打开 http://127.0.0.1:' + UI_PORT + '/');
    process.exit(2);
  }
  process.exit(1);
});

server.listen(UI_PORT, '127.0.0.1', () => {
  slog('server started port ' + UI_PORT + ' pid ' + process.pid);
  log('池馆答题助手已就绪：输入手机号和密码后点“开始答题”', 'dim');
});