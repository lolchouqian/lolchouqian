/**
 * 英雄联盟内战抽签系统 · 后端
 * Node 18+ / Express 4 / JSON 文件存储（零原生依赖，部署最简单）
 *
 * 环境变量
 *   PORT         端口（Railway 会自动注入，不用改）
 *   ADMIN_PASS   管理口令，默认 lol2026，务必修改
 *   DATA_FILE    数据文件路径，默认 ./data.json
 *                Railway 上必须填 /data/data.json，并把 Volume 挂到 /data
 *   ALLOW_ORIGIN 允许的前端地址，默认 *（正式环境建议填你的 Vercel 域名）
 *
 * 启动：npm start
 */
'use strict';

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASS = process.env.ADMIN_PASS || 'lol2026';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || '*';

const TOKEN_TTL = 12 * 3600 * 1000;
const MAX_PLAYERS = 100;
const RESTARTS = 50;
const ITER_LIMIT = 5000;

/* =========================================================
   数据结构（三段式）
   { rev, updatedAt, config, players, drawResult }
   ========================================================= */
function defaultData() {
  return {
    rev: 1,
    updatedAt: Date.now(),
    config: {
      teamCount: 2,
      teamSize: 5,
      defaultScore: 5,
      showScores: true,
      locked: false,
      teamNames: ['蓝队', '红队', '黄队']
    },
    players: [],
    drawResult: null
  };
}

function clamp(n, a, b) {
  n = Number(n);
  if (!Number.isFinite(n)) return a;
  return Math.min(b, Math.max(a, n));
}

function clean(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, max);
}

function normalizePlayer(p) {
  if (!p || typeof p !== 'object') return null;
  return {
    id: clean(p.id, 40) || newId(),
    nick: clean(p.nick, 12) || '玩家',
    gameId: clean(p.gameId, 24),
    score: clamp(p.score, 0, 20),
    scored: p.scored === true,
    ts: Number(p.ts) || Date.now()
  };
}

function newId() {
  return 'p_' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
}

/* ---------------- 存储：JSON 文件 + 原子写 ---------------- */
function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const base = defaultData();
    const c = raw.config || {};
    return {
      rev: Number(raw.rev) || 1,
      updatedAt: Number(raw.updatedAt) || Date.now(),
      config: {
        teamCount: c.teamCount === 3 ? 3 : 2,
        teamSize: Math.round(clamp(c.teamSize, 1, 12)) || 5,
        defaultScore: clamp(c.defaultScore, 0, 20),
        showScores: c.showScores !== false,
        locked: c.locked === true,
        teamNames: Array.isArray(c.teamNames) && c.teamNames.length === 3
          ? c.teamNames.map((x, i) => clean(x, 8) || base.config.teamNames[i])
          : base.config.teamNames
      },
      players: Array.isArray(raw.players) ? raw.players.map(normalizePlayer).filter(Boolean) : [],
      drawResult: raw.drawResult && Array.isArray(raw.drawResult.teams) ? raw.drawResult : null
    };
  } catch (e) {
    return defaultData();
  }
}

let data = loadData();

let saveChain = Promise.resolve();
function save() {
  const snapshot = JSON.stringify(data, null, 2);
  saveChain = saveChain
    .then(() => fsp.mkdir(path.dirname(DATA_FILE), { recursive: true }))
    .then(() => fsp.writeFile(DATA_FILE + '.tmp', snapshot, 'utf8'))
    .then(() => fsp.rename(DATA_FILE + '.tmp', DATA_FILE))
    .then(() => { console.log('[save] 已保存，rev=' + data.rev); })
    .catch((e) => console.error('[save] 写入失败：', e.message));
  return saveChain;
}

function touch(next) {
  if (next) data = Object.assign(data, next);
  data.rev += 1;
  data.updatedAt = Date.now();
  save();
}

/* ---------------- 管理员会话 ---------------- */
const tokens = new Map();

function passOk(input) {
  const a = crypto.createHash('sha256').update(String(input)).digest();
  const b = crypto.createHash('sha256').update(String(ADMIN_PASS)).digest();
  return crypto.timingSafeEqual(a, b);
}

function isAdmin(req) {
  const t = req.get('x-admin-token');
  if (!t || !tokens.has(t)) return false;
  if (tokens.get(t) < Date.now()) { tokens.delete(t); return false; }
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [t, exp] of tokens) if (exp < now) tokens.delete(t);
}, 10 * 60 * 1000).unref();

/* =========================================================
   抽签算法：分数降序蛇形初始解 + 局部搜索 + 50 次重启
   目标：先压平各队总分极差，再压方差
   ========================================================= */
function scoreOf(p, cfg) {
  return p.scored ? p.score : cfg.defaultScore;
}

function teamTotalOf(team, cfg) {
  return team.reduce((s, p) => s + scoreOf(p, cfg), 0);
}

function evaluate(teams, cfg, ext) {
  const totals = teams.map((t) => teamTotalOf(t, cfg));
  const mx = Math.max.apply(null, totals);
  const mn = Math.min.apply(null, totals);
  const sum = totals.reduce((a, b) => a + b, 0);
  const mean = sum / totals.length;
  let variance = 0;
  for (let i = 0; i < totals.length; i++) variance += (totals[i] - mean) * (totals[i] - mean);
  variance = variance / totals.length;
  const violations = ext ? countViolations(teams, cfg, ext) : 0;
  return {
    totals,
    mean,
    range: mx - mn,
    variance,
    violations,
    // 硬规则（最高分与最低分不同队）权重最高，其次极差，最后方差
    cost: violations * 1e8 + (mx - mn) * 10000 + variance * 10
  };
}

/* ---------- 硬规则：并列最高分的人不能同队，并列最低分的人也不能同队 ---------- */
// 例：有 3 个人都是 9 分（全场最高）→ 这 3 个人必须分在 3 个不同的队伍里
// 若人数超过队数（必然无法完全拆开），则按「最少冲突对数」为下限，其余继续追求均衡
function minPairsFor(n, T) {
  if (n <= 1) return 0;
  const q = Math.floor(n / T);
  const r = n % T;
  const c2 = (x) => (x * (x - 1)) / 2;
  return r * c2(q + 1) + (T - r) * c2(q);
}

function extremesOf(items) {
  let hi = -Infinity;
  let lo = Infinity;
  for (const it of items) {
    if (it.score > hi) hi = it.score;
    if (it.score < lo) lo = it.score;
  }
  let hiCount = 0;
  let loCount = 0;
  for (const it of items) {
    if (it.score >= hi - 1e-9) hiCount++;
    if (it.score <= lo + 1e-9) loCount++;
  }
  return { hi, lo, hiCount, loCount, strict: false };
}

function countViolations(teams, cfg, ext) {
  if (!(ext.hi > ext.lo)) return 0;
  const T = teams.length;
  let pairs = 0;
  for (const t of teams) {
    let h = 0;
    let l = 0;
    for (const p of t) {
      const s = scoreOf(p, cfg);
      if (s >= ext.hi - 1e-9) h++;
      if (s <= ext.lo + 1e-9) l++;
    }
    pairs += (h * (h - 1)) / 2 + (l * (l - 1)) / 2;
  }
  const floorPairs = minPairsFor(ext.hiCount, T) + minPairsFor(ext.loCount, T);
  return Math.max(0, pairs - floorPairs);
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

function signatureOf(teams) {
  return teams.map((t) => t.map((p) => p.id).sort().join('|')).sort().join('//');
}

// 蛇形：分数降序（同分先随机打乱保证公平），A-B-B-A-A-B…
function serpentine(items, T) {
  const sorted = shuffleInPlace(items.slice()).sort((a, b) => b.score - a.score);
  const teams = Array.from({ length: T }, () => []);
  for (let k = 0; k < sorted.length; k++) {
    const round = Math.floor(k / T);
    const pos = k % T;
    teams[round % 2 === 0 ? pos : T - 1 - pos].push(sorted[k].p);
  }
  return teams;
}

function randomTeams(items, T, S) {
  const arr = shuffleInPlace(items.slice());
  const teams = Array.from({ length: T }, () => []);
  for (let i = 0; i < arr.length; i++) teams[Math.min(T - 1, Math.floor(i / S))].push(arr[i].p);
  return teams;
}

// 定向修补：为了让「最高分与最低分不同队」这条硬规则一定成立，
// 在所有两两交换里挑一个让整体代价最小的（优先消违规，其次压极差）
function repairExtremes(teams, cfg, ext) {
  if (!(ext.hi > ext.lo)) return false;
  let moved = false;
  for (let guard = 0; guard < 60; guard++) {
    if (countViolations(teams, cfg, ext) === 0) break;
    const cur = evaluate(teams, cfg, ext);
    let bestSwap = null;
    for (let a = 0; a < teams.length; a++) {
      for (let b = 0; b < teams.length; b++) {
        if (a === b) continue;
        for (let i = 0; i < teams[a].length; i++) {
          for (let j = 0; j < teams[b].length; j++) {
            const tmp = teams[a][i];
            teams[a][i] = teams[b][j];
            teams[b][j] = tmp;
            const ev = evaluate(teams, cfg, ext);
            if (ev.cost < cur.cost - 1e-9 && (!bestSwap || ev.cost < bestSwap.cost - 1e-9)) {
              bestSwap = { a, i, b, j, cost: ev.cost };
            }
            teams[b][j] = teams[a][i];
            teams[a][i] = tmp;
          }
        }
      }
    }
    if (!bestSwap) break;
    const tmp = teams[bestSwap.a][bestSwap.i];
    teams[bestSwap.a][bestSwap.i] = teams[bestSwap.b][bestSwap.j];
    teams[bestSwap.b][bestSwap.j] = tmp;
    moved = true;
  }
  return moved;
}

function runDraw(cfg, pool, avoidSig) {
  const T = cfg.teamCount;
  const S = cfg.teamSize;
  const items = pool.slice(0, T * S).map((p) => ({ p, score: scoreOf(p, cfg) }));
  const ext = extremesOf(items);

  let best = null;
  let bestEval = null;
  let sig = '';
  // 分数相同的人随机洗牌 + 若与上次结果完全一样则重跑，保证「重新抽签会打乱同分选手」
  for (let attempt = 0; attempt < 12; attempt++) {
    best = null;
    bestEval = null;

    for (let r = 0; r < RESTARTS; r++) {
      const teams = r === 0 ? serpentine(items, T) : randomTeams(items, T, S);
      let cur = evaluate(teams, cfg, ext);
      let iter = 0;

      while (iter < ITER_LIMIT && (cur.violations > 0 || cur.range > 0)) {
        iter++;
        const a = Math.floor(Math.random() * T);
        const b = Math.floor(Math.random() * T);
        if (a === b) continue;
        const ta = teams[a];
        const tb = teams[b];
        if (!ta.length || !tb.length) continue;
        const i = Math.floor(Math.random() * ta.length);
        const j = Math.floor(Math.random() * tb.length);
        const tmp = ta[i]; ta[i] = tb[j]; tb[j] = tmp;
        const ev = evaluate(teams, cfg, ext);
        if (ev.cost < cur.cost - 1e-9) cur = ev;
        else if (Math.abs(ev.cost - cur.cost) <= 1e-9 && Math.random() < 0.35) cur = ev; // 等分时随机漂移，打散同分组合
        else { const back = ta[i]; ta[i] = tb[j]; tb[j] = back; }
      }

      // 收尾修补：还有违规（最高分与最低分同队）就定向交换修掉
      if (cur.violations > 0) {
        const fix = repairExtremes(teams, cfg, ext);
        if (fix) cur = evaluate(teams, cfg, ext);
      }

      if (!best || cur.cost < bestEval.cost - 1e-9) {
        bestEval = cur;
        best = teams.map((t) => t.slice());
      }
    }

    sig = signatureOf(best);
    if (!avoidSig || sig !== avoidSig) break;
  }

  return {
    teams: best,
    eval: bestEval,
    restarts: RESTARTS,
    iterLimit: ITER_LIMIT,
    ext,
    constraintMet: bestEval.violations === 0,
    signature: sig
  };
}

function rate(range, mean) {
  const ratio = mean > 0 ? range / mean : 0;
  if (ratio <= 0.03) return { level: 'great', label: '极佳', ratio };
  if (ratio <= 0.06) return { level: 'good', label: '良好', ratio };
  if (ratio <= 0.10) return { level: 'ok', label: '一般', ratio };
  return { level: 'bad', label: '偏差大 · 建议重抽', ratio };
}

function statsOf(teams) {
  const totals = teams.map((t) => t.total);
  const max = Math.max.apply(null, totals);
  const min = Math.min.apply(null, totals);
  const mean = totals.reduce((a, b) => a + b, 0) / totals.length;
  const range = max - min;
  const r = rate(range, mean);
  return { totals, max, min, mean, range, ratio: r.ratio, rating: { level: r.level, label: r.label } };
}

function snap(p, cfg) {
  return { id: p.id, nick: p.nick, gameId: p.gameId, score: scoreOf(p, cfg) };
}

/* ---------------- 对外数据（未公开分数时脱敏） ---------------- */
function publicState(admin) {
  const cfg = data.config;
  const hide = !admin && !cfg.showScores;

  const players = data.players.map((p) => ({
    id: p.id,
    nick: p.nick,
    gameId: p.gameId,
    score: hide ? null : (p.scored ? p.score : cfg.defaultScore),
    scored: p.scored,
    ts: p.ts
  }));

  let draw = data.drawResult;
  if (draw && hide) {
    draw = {
      createdAt: draw.createdAt,
      meta: draw.meta,
      stats: draw.stats,
      teams: draw.teams.map((t) => ({
        name: t.name, total: t.total, count: t.count,
        players: t.players.map((p) => ({ id: p.id, nick: p.nick, gameId: p.gameId, score: null }))
      })),
      bench: (draw.bench || []).map((p) => ({ id: p.id, nick: p.nick, gameId: p.gameId, score: null }))
    };
  }

  return {
    rev: data.rev,
    updatedAt: data.updatedAt,
    config: cfg,
    players,
    drawResult: draw
  };
}

/* ---------------- 限流 ---------------- */
const hits = new Map();
function rateLimit(limit, windowMs) {
  return (req, res, next) => {
    const ip = req.ip || 'unknown';
    const now = Date.now();
    let rec = hits.get(ip);
    if (!rec || rec.reset < now) { rec = { count: 0, reset: now + windowMs }; hits.set(ip, rec); }
    if (++rec.count > limit) return res.status(429).json({ ok: false, message: '操作太频繁，请稍后再试' });
    next();
  };
}

/* ---------------- 应用 ---------------- */
const app = express();
app.set('trust proxy', true);
app.use(cors({
  origin: ALLOW_ORIGIN === '*' ? true : ALLOW_ORIGIN.split(',').map((s) => s.trim()),
  allowedHeaders: ['Content-Type', 'x-admin-token'],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  maxAge: 86400
}));
app.use(express.json({ limit: '256kb' }));

app.get('/', (req, res) => res.json({ ok: true, service: 'lol-draw-api', rev: data.rev }));
app.get('/api/health', (req, res) => res.json({ ok: true, time: Date.now() }));

/* 全量状态：前端轮询这个接口实现实时同步 */
app.get('/api/state', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(publicState(isAdmin(req)));
});

/* ---------- 报名 / 取消（无需口令） ---------- */
app.post('/api/players', rateLimit(30, 60 * 1000), (req, res) => {
  const b = req.body || {};
  const nick = clean(b.nick, 12);
  const gameId = clean(b.gameId, 24); // 兼容旧客户端，可为空

  if (!nick) return res.status(400).json({ ok: false, message: '请填写昵称' });
  if (data.players.length >= MAX_PLAYERS) {
    return res.status(400).json({ ok: false, message: `报名已满（上限 ${MAX_PLAYERS} 人）` });
  }
  if (data.players.some((p) => p.nick.toLowerCase() === nick.toLowerCase())) {
    return res.status(409).json({ ok: false, message: `昵称「${nick}」已报名，不能重复报名` });
  }

  data.players.push({
    id: newId(), nick, gameId,
    score: data.config.defaultScore, scored: false, ts: Date.now()
  });
  touch();
  res.json(Object.assign({ ok: true }, publicState(isAdmin(req))));
});

app.delete('/api/players/:id', rateLimit(60, 60 * 1000), (req, res) => {
  const id = clean(req.params.id, 40);
  const idx = data.players.findIndex((p) => p.id === id);
  if (idx < 0) return res.status(404).json({ ok: false, message: '该选手不存在' });
  if (data.config.locked && !isAdmin(req)) {
    return res.status(403).json({ ok: false, message: '抽签已锁定，暂时不能取消报名' });
  }
  const removed = data.players.splice(idx, 1)[0];
  touch();
  res.json(Object.assign({ ok: true, removed: removed.nick }, publicState(isAdmin(req))));
});

/* ---------- 管理员：登录 ---------- */
app.post('/api/admin/login', rateLimit(20, 60 * 1000), (req, res) => {
  const pass = String((req.body && req.body.pass) || '');
  if (!passOk(pass)) return res.status(401).json({ ok: false, message: '口令错误' });
  const token = crypto.randomBytes(24).toString('hex');
  tokens.set(token, Date.now() + TOKEN_TTL);
  res.json({ ok: true, token, state: publicState(true) });
});

/* ---------- 管理员：改选手（定分 / 改名 / 删除） ---------- */
app.patch('/api/players/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, message: '管理会话已失效，请重新登录' });
  const p = data.players.find((x) => x.id === clean(req.params.id, 40));
  if (!p) return res.status(404).json({ ok: false, message: '该选手不存在' });

  const b = req.body || {};
  if (b.nick !== undefined) {
    const v = clean(b.nick, 12);
    if (!v) return res.status(400).json({ ok: false, message: '昵称不能为空' });
    if (data.players.some((x) => x.id !== p.id && x.nick.toLowerCase() === v.toLowerCase())) {
      return res.status(409).json({ ok: false, message: '这个昵称已有人使用' });
    }
    p.nick = v;
  }
  if (b.gameId !== undefined) {
    p.gameId = clean(b.gameId, 24); // 兼容旧客户端，仅记录不校验
  }
  if (b.score !== undefined) {
    p.score = clamp(b.score, 0, 20);
    p.scored = true;
  }
  if (b.scored !== undefined) p.scored = b.scored === true;

  touch();
  res.json(Object.assign({ ok: true }, publicState(true)));
});

/* ---------- 管理员：配置 ---------- */
app.put('/api/config', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, message: '管理会话已失效，请重新登录' });
  const b = req.body || {};
  const c = data.config;
  if (b.teamCount !== undefined) c.teamCount = Number(b.teamCount) === 3 ? 3 : 2;
  if (b.teamSize !== undefined) c.teamSize = Math.round(clamp(b.teamSize, 1, 12)) || 5;
  if (b.defaultScore !== undefined) c.defaultScore = clamp(b.defaultScore, 0, 20);
  if (b.showScores !== undefined) c.showScores = b.showScores !== false;
  if (b.locked !== undefined) c.locked = b.locked === true;
  if (Array.isArray(b.teamNames)) {
    c.teamNames = [0, 1, 2].map((i) => clean(b.teamNames[i], 8) || ['蓝队', '红队', '黄队'][i]);
  }
  touch();
  res.json(Object.assign({ ok: true }, publicState(true)));
});

/* ---------- 管理员：抽签（算法在服务端跑，所有人拿到的结果一致） ---------- */
app.post('/api/draw', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, message: '管理会话已失效，请重新登录' });
  const cfg = data.config;
  if (cfg.locked) return res.status(403).json({ ok: false, message: '抽签结果已锁定，请先解锁' });

  const need = cfg.teamCount * cfg.teamSize;
  const all = data.players.slice().sort((a, b) => a.ts - b.ts);
  if (all.length < need) {
    return res.status(400).json({
      ok: false,
      message: `人数不足：需要 ${need} 人（${cfg.teamCount} 队 × 每队 ${cfg.teamSize} 人），当前 ${all.length} 人`
    });
  }

  const pool = all.slice(0, need);
  const bench = all.slice(need);

  // 已有结果时，重抽会避开一模一样的组合，保证同分选手被重新洗到不同队
  let prevSig = '';
  if (data.drawResult && data.drawResult.meta && data.drawResult.meta.signature) {
    prevSig = data.drawResult.meta.signature;
  }
  const result = runDraw(cfg, pool, prevSig);

  const teams = result.teams.map((t, i) => {
    const members = t.map((p) => snap(p, cfg));
    return { name: cfg.teamNames[i] || '队伍' + (i + 1), count: members.length, total: members.reduce((s, p) => s + p.score, 0), players: members };
  });

  data.drawResult = {
    createdAt: Date.now(),
    teams,
    bench: bench.map((p) => snap(p, cfg)),
    stats: statsOf(teams),
    meta: {
      teamCount: cfg.teamCount,
      teamSize: cfg.teamSize,
      restarts: result.restarts,
      iterLimit: result.iterLimit,
      variance: Math.round(result.eval.variance * 100) / 100,
      signature: result.signature,
      topScore: result.ext.hi,
      lowScore: result.ext.lo,
      topCount: result.ext.hiCount,
      lowCount: result.ext.loCount,
      extremesSeparated: result.constraintMet,
      rule: 'split-ties'
    }
  };
  data.config.locked = false;
  touch();
  res.json(Object.assign({ ok: true }, publicState(true)));
});

/* ---------- 管理员：手动交换两人（结果不分先后，直接传两个选手 id） ---------- */
app.post('/api/swap', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, message: '管理会话已失效，请重新登录' });
  if (!data.drawResult) return res.status(400).json({ ok: false, message: '还没有抽签结果' });
  if (data.config.locked) return res.status(403).json({ ok: false, message: '结果已锁定，请先解锁' });

  const a = clean(req.body && req.body.a, 40);
  const b = clean(req.body && req.body.b, 40);
  if (!a || !b || a === b) return res.status(400).json({ ok: false, message: '请选择两个不同的选手' });

  const teams = data.drawResult.teams;
  let pa = null, pb = null, ta = -1, tb = -1, ia = -1, ib = -1;
  teams.forEach((t, ti) => t.players.forEach((p, pi) => {
    if (p.id === a) { pa = p; ta = ti; ia = pi; }
    if (p.id === b) { pb = p; tb = ti; ib = pi; }
  }));
  if (!pa || !pb) return res.status(404).json({ ok: false, message: '选手不在本次分组中' });
  if (ta === tb) return res.status(400).json({ ok: false, message: '两人在同一队，交换没有意义' });

  teams[ta].players[ia] = pb;
  teams[tb].players[ib] = pa;
  teams.forEach((t) => { t.total = t.players.reduce((s, p) => s + (Number(p.score) || 0), 0); });
  data.drawResult.stats = statsOf(teams);
  touch();
  res.json(Object.assign({ ok: true }, publicState(true)));
});

/* ---------- 管理员：清空抽签结果 / 清空全部 ---------- */
app.delete('/api/result', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, message: '管理会话已失效，请重新登录' });
  data.drawResult = null;
  data.config.locked = false;
  touch();
  res.json(Object.assign({ ok: true }, publicState(true)));
});

app.post('/api/reset', (req, res) => {
  if (!isAdmin(req)) return res.status(401).json({ ok: false, message: '管理会话已失效，请重新登录' });
  const keep = data.config;
  data = defaultData();
  data.config.teamCount = keep.teamCount;
  data.config.teamSize = keep.teamSize;
  data.config.defaultScore = keep.defaultScore;
  data.config.teamNames = keep.teamNames;
  data.rev = keep ? data.rev : 1;
  touch();
  res.json(Object.assign({ ok: true }, publicState(true)));
});

/* ---------- 兜底 ---------- */
app.use((req, res) => res.status(404).json({ ok: false, message: '接口不存在' }));
app.use((err, req, res, next) => {
  console.error('[error]', err.message);
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ ok: false, message: '请求体不是合法 JSON' });
  res.status(500).json({ ok: false, message: '服务器内部错误' });
});

app.listen(PORT, () => {
  console.log('LOL 内战抽签后端已启动');
  console.log('  端口：' + PORT);
  console.log('  数据文件：' + DATA_FILE);
  console.log('  允许来源：' + ALLOW_ORIGIN);
  console.log('  管理口令：' + (ADMIN_PASS === 'lol2026' ? 'lol2026（默认，请用 ADMIN_PASS 环境变量修改）' : '已通过环境变量设置'));
});