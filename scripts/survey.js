#!/usr/bin/env node
/*
 * 通用「摸底」脚本：不依赖任何写死的课程/班级/内容 ID。
 *
 * 发现链路（全部用页面内的登录态 token 调正式接口）：
 *   1) /api/users/me                                             → 当前账号 id
 *   2) /api/classroom-students?filter={where:{studentId}}        → 我加入的班级
 *   3) /api/classrooms/<班级>/full-stat                          → 班级里的课程 + 内容清单
 *   4) /api/user/course-contents/<内容>                          → 每个内容的 Task / 题目 / 提交记录
 *
 * 对每个 Task 判定：
 *   - done      已提交（给出 score / cheat）
 *   - canAuto   是否「客观且平台自带参考答案」→ 本工具能自动作答并提交
 *   - types     该 Task 包含的题型
 *
 * 输出（stdout 一行 JSON）：
 *   { ok, me:{id,name,studentId}, classrooms, courses, contents:[{cid, courseId, courseName, classroomId, name, tasks:[{id,name,done,score,cheat,canAuto,types}]}] }
 *
 * 用法: node scripts/survey.js [port]
 */
'use strict';
const http = require('http');

const PORT = String(process.argv[2] || 62121);

function httpJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error('CDP timeout')));
  });
}

// ---------------- 在页面里执行（会被 toString 注入，不能引用 Node 变量） ----------------
async function inPageSurvey() {
  const tok = localStorage.getItem('AUTH_TOKEN') || '';
  const auth = /^Bearer /i.test(tok) ? tok : ('Bearer ' + tok);
  const H = { headers: { Authorization: auth } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const get = async (u) => {
    for (let k = 0; k < 3; k++) {
      try {
        const r = await fetch(u, H);
        if (r.status === 429 || r.status >= 500) { await sleep(600); continue; }
        if (!r.ok) return { __status: r.status };
        return await r.json();
      } catch (e) { await sleep(500); }
    }
    return { __status: 0 };
  };
  const f = (o) => encodeURIComponent(JSON.stringify(o));

  const me = await get('/api/users/me');
  if (!me || me.__status) return JSON.stringify({ ok: false, error: '读取账号信息失败（可能未登录）', status: me && me.__status });

  const OBJ = { single_choice: 1, true_false: 1, multiple_choices: 1 };
  const typeSupported = (t) => !!OBJ[t] || String(t).indexOf('fill_in_the_blank') === 0;
  const ansVal = (q) => { const a = q.answer; if (a && typeof a === 'object' && 'value' in a) return a.value; return a; };
  const blankArr = (q) => {
    const v = ansVal(q);
    let arr = Array.isArray(v) ? v : (v !== null && v !== undefined && v !== '' ? [v] : []);
    if (!arr.length) {
      arr = [...(String(q.originalTitle || '')).matchAll(/\{\{_\}\}\[([^\]]*)\]/g)].map((m) => m[1].replace(/\|\d+$/, '').trim());
    }
    return arr.filter((x) => String(x == null ? '' : x).replace(/<[^<>]*>/g, '').trim() !== '');
  };
  const answerable = (q) => {
    const t = String(q.type || '');
    if (t === 'single_choice') { const v = ansVal(q); return v !== undefined && v !== null && String(v).trim() !== ''; }
    if (t === 'true_false') { const v = ansVal(q); if (v && typeof v === 'object' && !('value' in v)) return true; return v !== undefined && v !== null && String(v).trim() !== ''; }
    if (t === 'multiple_choices') {
      const v = ansVal(q);
      const arr = Array.isArray(v) ? v : (typeof v === 'string' ? v.split(/[,\s;|]+/).filter((s) => s !== '') : (v !== null && v !== undefined && v !== '' ? [v] : []));
      return arr.length > 0;
    }
    if (t.indexOf('fill_in_the_blank') === 0) return blankArr(q).length > 0;
    return false;
  };

  // 我加入的班级
  const cs = await get('/api/classroom-students?filter=' + f({ where: { studentId: me.id }, limit: 300 }));
  const classroomIds = [];
  if (Array.isArray(cs)) {
    for (const x of cs) {
      if (x && x.classroomId && classroomIds.indexOf(x.classroomId) < 0) classroomIds.push(x.classroomId);
    }
  }

  // 班级 → 课程 → 内容
  const items = [];       // {cid, courseId, courseName, classroomId}
  const seen = {};
  const coursesSet = {};
  for (const roomId of classroomIds) {
    const st = await get('/api/classrooms/' + roomId + '/full-stat');
    if (!st || st.__status || !Array.isArray(st.courses)) continue;
    for (const c of st.courses) {
      if (c && c.id) coursesSet[c.id] = true;
      for (const it of (c.contents || [])) {
        const cid = it && it.content && it.content.id;
        if (!cid || seen[cid]) continue;
        seen[cid] = 1;
        items.push({ cid, courseId: c.id, courseName: String(c.name || '').slice(0, 60), classroomId: roomId, name: String((it.content && it.content.name) || '').slice(0, 80) });
      }
    }
  }

  // 每个内容 → Task / 题目 / 记录
  const contents = new Array(items.length);
  let idx = 0;
  async function worker() {
    for (;;) {
      const i = idx++;
      if (i >= items.length) return;
      const it = items[i];
      const d = await get('/api/user/course-contents/' + it.cid);
      if (!d || d.__status || !Array.isArray(d.courseTasks)) { contents[i] = null; continue; }
      const tasks = [];
      for (const t of d.courseTasks) {
        const qs = t.questions || [];
        const types = {};
        let canAuto = qs.length > 0;
        for (const q of qs) {
          const ty = String(q.type || 'null');
          types[ty] = (types[ty] || 0) + 1;
          if (!canAuto) continue;
          if (!typeSupported(ty) || !answerable(q)) canAuto = false;
        }
        const recs = t.courseTaskRecords || [];
        const r0 = recs[0];
        tasks.push({
          id: t.id,
          name: String(t.name || '').slice(0, 60),
          done: recs.length > 0,
          score: r0 ? r0.score : null,
          cheat: r0 ? !!r0.isCheating : false,
          canAuto,
          types,
        });
      }
      contents[i] = { cid: it.cid, courseId: it.courseId, courseName: it.courseName, classroomId: it.classroomId, name: it.name, tasks };
    }
  }
  const workers = [];
  for (let k = 0; k < 5; k++) workers.push(worker());
  await Promise.all(workers);

  return JSON.stringify({
    ok: true,
    me: { id: me.id, name: me.name || '', studentId: me.studentId || '' },
    classrooms: classroomIds.length,
    courses: Object.keys(coursesSet).length,
    contents: contents.filter(Boolean),
  });
}

// ---------------- Node 侧：连 CDP，注入执行，打印结果 ----------------
(async () => {
  const list = await httpJson(`http://127.0.0.1:${PORT}/json/list`);
  const page = list.find((t) => t.type === 'page' && /pointhouse\.cn/.test(t.url)) || list.find((t) => t.type === 'page');
  if (!page) { console.log(JSON.stringify({ ok: false, error: '没有可操作的页面标签' })); process.exit(0); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const r = await new Promise((resolve) => {
    const myId = 1;
    const h = (ev) => { const m = JSON.parse(ev.data); if (m.id === myId) { ws.removeEventListener('message', h); resolve(m); } };
    ws.addEventListener('message', h);
    ws.send(JSON.stringify({ id: myId, method: 'Runtime.evaluate', params: { expression: '(' + inPageSurvey.toString() + ')()', awaitPromise: true, returnByValue: true } }));
  });
  try { ws.close(); } catch (e) { /* ignore */ }
  const rr = r && r.result;
  if (!rr || rr.exceptionDetails) {
    console.log(JSON.stringify({ ok: false, error: '页面脚本异常: ' + JSON.stringify(rr && rr.exceptionDetails || r).slice(0, 300) }));
    process.exit(0);
  }
  process.stdout.write(rr.result && rr.result.value ? rr.result.value : JSON.stringify({ ok: false, error: '空结果' }));
})().catch((e) => { console.log(JSON.stringify({ ok: false, error: String(e && e.message || e) })); process.exit(0); });
