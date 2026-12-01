'use strict';
/* 会议考勤系统 - 轻量服务端（零依赖，Node.js 内置模块） */
process.env.TZ = 'Asia/Shanghai'; /* 云服务器多为 UTC，强制按北京时间计算签到时间与迟到判定 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const PORT = Number(process.env.PORT || 8765);
const DIR = __dirname;
const DATA = path.join(DIR, 'data.json');

function hashPwd(s) {
  s = String(s == null ? '' : s);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (h2 >>> 0) + (h1 >>> 0)).toString(16).padStart(16, '0');
}
function defaults() {
  return {
    meetings: [], records: [], settings: { lateMinutes: 10 }, createdNames: [],
    lastExport: 0, checkinBase: '',
    account: { username: 'admin', passwordHash: hashPwd('admin123'), changed: false }
  };
}
function loadData() {
  try {
    const s = JSON.parse(fs.readFileSync(DATA, 'utf8'));
    if (Array.isArray(s.meetings) && Array.isArray(s.records)) {
      const d = defaults();
      return Object.assign(d, s, { account: Object.assign(d.account, s.account || {}) });
    }
  } catch (e) {}
  return defaults();
}
let state = loadData();
const tokens = new Map();

function persist() {
  try { fs.writeFileSync(DATA, JSON.stringify(state, null, 2)); }
  catch (e) { console.error('[data] 保存失败:', e.message); }
}
function send(res, obj, code) {
  const body = JSON.stringify(obj);
  res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function fail(res, msg, code) { send(res, { ok: false, error: msg }, code || 400); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', c => { buf += c; if (buf.length > 4e6) req.destroy(); });
    req.on('end', () => { try { resolve(buf ? JSON.parse(buf) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function auth(req) {
  const t = String(req.headers['x-token'] || '');
  if (!t || !tokens.has(t)) return false;
  if (Date.now() - tokens.get(t) > 86400000) { tokens.delete(t); return false; }
  tokens.set(t, Date.now());
  return true;
}
function lanIP() {
  const ns = os.networkInterfaces();
  for (const name of Object.keys(ns)) {
    for (const n of ns[name]) if (n.family === 'IPv4' && !n.internal) return n.address;
  }
  return '127.0.0.1';
}
function pad2(n) { return String(n).padStart(2, '0'); }
function fmtTime(ts) {
  const d = new Date(ts);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}
function distanceM(a, b, c, d) {
  const R = 6371000, rad = x => x * Math.PI / 180;
  const x = Math.sin(rad(c - a) / 2) ** 2 + Math.cos(rad(a)) * Math.cos(rad(c)) * Math.sin(rad(d - b) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
function publicMeeting(m) {
  return {
    code: m.code, title: m.title, date: m.date, start: m.start, end: m.end || '',
    location: m.location || '', signinStart: m.signinStart || '', signinEnd: m.signinEnd || '',
    lat: m.lat || '', lng: m.lng || '', radius: m.radius || 0
  };
}
function windowText(m) {
  if (!m.signinStart || !m.signinEnd) return '未设置签到窗口';
  return m.signinStart.replace('T', ' ') + ' 至 ' + m.signinEnd.replace('T', ' ');
}

function serveStatic(res, file) {
  const name = path.basename(file);
  const allowed = { 'meeting-attendance.html': 1, 'checkin.html': 1 };
  if (!allowed[name]) { res.writeHead(404); res.end('Not found'); return; }
  const p = path.join(DIR, 'meeting-attendance.html');
  if (!fs.existsSync(p)) { res.writeHead(404); res.end('Not found'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  fs.createReadStream(p).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = u.pathname;
  try {
    if (p === '/' || p === '/meeting-attendance.html') return serveStatic(res, 'meeting-attendance.html');
    if (p === '/checkin.html') return serveStatic(res, 'checkin.html');

    if (p === '/api/info' && req.method === 'GET') {
      return send(res, { ok: true, lanIP: lanIP(), port: PORT, time: Date.now() });
    }
    if (p === '/api/login' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.username !== state.account.username || hashPwd(b.password) !== state.account.passwordHash) return fail(res, '用户名或密码错误', 401);
      const token = require('crypto').randomBytes(18).toString('hex');
      tokens.set(token, Date.now());
      return send(res, { ok: true, token, username: state.account.username });
    }
    if (p === '/api/password' && req.method === 'POST') {
      if (!auth(req)) return fail(res, '登录已过期，请重新登录', 401);
      const b = await readBody(req);
      if (hashPwd(b.old) !== state.account.passwordHash) return fail(res, '当前密码不正确');
      if (String(b.next || '').length < 4) return fail(res, '新密码至少 4 位');
      state.account.passwordHash = hashPwd(b.next);
      state.account.changed = true;
      persist();
      return send(res, { ok: true });
    }
    if (p === '/api/state') {
      if (!auth(req)) return fail(res, '登录已过期，请重新登录', 401);
      if (req.method === 'GET') {
        const copy = Object.assign({}, state);
        delete copy.account;
        return send(res, Object.assign({ ok: true }, copy));
      }
      if (req.method === 'POST') {
        const b = await readBody(req);
        if (!Array.isArray(b.meetings) || !Array.isArray(b.records)) return fail(res, '数据格式不正确');
        state.meetings = b.meetings;
        state.records = b.records;
        state.settings = Object.assign(state.settings, b.settings || {});
        state.createdNames = b.createdNames || [];
        state.lastExport = b.lastExport || 0;
        state.checkinBase = b.checkinBase || '';
        persist();
        return send(res, { ok: true });
      }
    }
    if (p === '/api/meeting' && req.method === 'GET') {
      const code = String(u.searchParams.get('code') || '').trim().toUpperCase();
      const m = state.meetings.find(x => x.code === code && !x.draft);
      if (!m) return fail(res, '未找到该签到码对应的会议');
      return send(res, Object.assign({ ok: true, windowText: windowText(m), restricted: !!(m.lat !== '' && m.lng !== '' && Number(m.radius) > 0) }, publicMeeting(m)));
    }
    if (p === '/api/checkin' && req.method === 'POST') {
      const b = await readBody(req);
      const code = String(b.code || '').trim().toUpperCase();
      const name = String(b.name || '').trim();
      if (!code || !name) return fail(res, '请填写姓名并确认签到码');
      const m = state.meetings.find(x => x.code === code && !x.draft);
      if (!m) return fail(res, '未找到该签到码对应的会议');
      const now = Date.now();
      const s = new Date(m.signinStart || '').getTime(), e = new Date(m.signinEnd || '').getTime();
      if (isFinite(s) && now < s) return fail(res, '签到尚未开放：' + windowText(m));
      if (isFinite(e) && now > e) return fail(res, '签到已截止：' + windowText(m));
      if (state.records.some(r => r.meetingId === m.id && r.name === name)) return fail(res, '该姓名已签到，请勿重复提交');
      let distance = '', lat = '', lng = '';
      if (m.lat !== '' && m.lng !== '' && Number(m.radius) > 0) {
        lat = String(b.lat || ''); lng = String(b.lng || '');
        if (!isFinite(Number(lat)) || !isFinite(Number(lng))) return fail(res, '请提供定位坐标，或手动填写经纬度');
        const d = distanceM(Number(m.lat), Number(m.lng), Number(lat), Number(lng));
        if (d > Number(m.radius)) return fail(res, '当前距离签到点 ' + Math.round(d) + ' 米，超出 ' + m.radius + ' 米范围');
        distance = String(Math.round(d));
      }
      const ts = Date.now();
      const late = ts > new Date(m.date + 'T' + m.start + ':00').getTime() + (state.settings.lateMinutes || 10) * 60000;
      const rec = {
        id: 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        meetingId: m.id, meetingTitle: m.title, meetingDate: m.date, meetingStart: m.start, meetingEnd: m.end || '',
        name, ts, time: fmtTime(ts), source: 'wechat', lat, lng, distance
      };
      state.records.push(rec);
      persist();
      return send(res, { ok: true, name, time: rec.time, status: late ? '迟到' : '准时', distance });
    }
    return fail(res, 'Not found', 404);
  } catch (e) {
    console.error('[api]', p, e.message);
    return fail(res, e.message || '服务器错误', 500);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('会议考勤服务已启动');
  console.log('本机访问: http://localhost:' + PORT + '/');
  console.log('局域网地址: http://' + lanIP() + ':' + PORT + '/');
  console.log('数据文件: ' + DATA);
});
