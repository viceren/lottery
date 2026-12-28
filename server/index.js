const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { MongoClient } = require('mongodb');

const app = express();
app.use(cors({ origin: '*' }));
app.get('/', (req, res) => {
  res.json({ ok: true, phase: state.phase, storage: mongo ? 'mongodb' : 'memory' });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  transports: ['polling', 'websocket'],
  pingTimeout: 60000,
  pingInterval: 25000
});

const PORT = process.env.PORT || 3001;
const MONGODB_URI = process.env.MONGODB_URI || '';
const MONGODB_DB = process.env.MONGODB_DB || 'lottery';
const ADMIN = 'ad';
const MIN_CAPACITY = 7;
const WINNER_ROLES = ['主', '正', '正', '正', '反', '反', '反'];
const NAME_RE = /^[\u4e00-\u9fa5]{1,10}$/;

// ---------- 状态 ----------
// phase: idle(未设人数) -> signup(报名中) -> ready(名单已满) -> reveal(分配揭晓中) -> ready(下一轮)
// assignments 仅保存在服务端，揭晓前不会下发给任何客户端
function createEmptyState() {
  return {
    phase: 'idle',
    capacity: 0,
    players: [],
    round: 0,
    cycle: 1,
    assignments: {},
    revealed: {},
    excluded: [],       // 当前循环内已中签的人
    selectionCount: {}, // 当前循环内每人中签次数，用于补位
    history: []         // 每轮记录：{ round, cycle, at, players, roles, winners }
  };
}

let state = createEmptyState();

function shuffle(array) {
  const arr = array.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function publicState() {
  const { assignments, ...rest } = state;
  return { ...rest };
}

function broadcastState() {
  io.emit('stateUpdate', publicState());
}

function fail(socket, msg) {
  socket.emit('errorMessage', msg);
}

function isAdmin(username) {
  return username === ADMIN;
}

// 随机选出 7 人并分配 1主/3正/3反，其余为空
function computeAssignments() {
  const { players, excluded, selectionCount } = state;
  let pool = players.filter((n) => !excluded.includes(n));

  // 不足 7 人时，从本循环已中签者中补位：优先中签次数最少、最早被排除的人
  if (pool.length < WINNER_ROLES.length) {
    const need = WINNER_ROLES.length - pool.length;
    const backfill = excluded
      .slice()
      .sort(
        (a, b) =>
          (selectionCount[a] || 0) - (selectionCount[b] || 0) ||
          excluded.indexOf(a) - excluded.indexOf(b)
      )
      .slice(0, need);
    pool = pool.concat(backfill);
  }

  const winners = shuffle(pool).slice(0, WINNER_ROLES.length);
  const roles = shuffle(WINNER_ROLES);

  const assignments = {};
  players.forEach((n) => { assignments[n] = '空'; });
  winners.forEach((n, i) => { assignments[n] = roles[i]; });
  return assignments;
}

function commit() {
  persist();
  broadcastState();
}

// ---------- 持久化（MongoDB，未配置时降级为内存） ----------
let mongo = null;
let saveChain = Promise.resolve();

async function initStorage() {
  if (!MONGODB_URI) {
    console.warn('[store] 未设置 MONGODB_URI，使用内存模式，服务重启后数据将丢失');
    return;
  }
  try {
    const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    await client.connect();
    mongo = client.db(MONGODB_DB).collection('state');
    const doc = await mongo.findOne({ _id: 'main' });
    if (doc) {
      delete doc._id;
      state = { ...createEmptyState(), ...doc };
      console.log(`[store] 已从 MongoDB 恢复状态：第 ${state.round} 轮，循环 ${state.cycle}，名单 ${state.players.length} 人`);
    } else {
      console.log('[store] MongoDB 已连接，无历史状态');
    }
  } catch (err) {
    mongo = null;
    console.warn('[store] MongoDB 连接失败，使用内存模式：', err.message);
  }
}

function persist() {
  if (!mongo) return;
  const snapshot = JSON.parse(JSON.stringify(state));
  saveChain = saveChain
    .then(() => mongo.updateOne({ _id: 'main' }, { $set: snapshot }, { upsert: true }))
    .catch((err) => console.warn('[store] 保存失败：', err.message));
}

// ---------- 事件 ----------
io.on('connection', (socket) => {
  socket.emit('stateUpdate', publicState());

  // 管理员设置人数 N，并开放报名
  socket.on('setCapacity', ({ username, capacity }) => {
    if (!isAdmin(username)) return fail(socket, '只有管理员可以设置人数');
    if (state.phase === 'reveal') return fail(socket, '本轮分配进行中，不能修改人数');
    const n = Number.parseInt(capacity, 10);
    if (!Number.isInteger(n) || n < MIN_CAPACITY) return fail(socket, `人数至少为 ${MIN_CAPACITY} 人`);
    if (n < state.players.length) return fail(socket, `已有 ${state.players.length} 人报名，人数不能少于已报名人数`);
    state.capacity = n;
    state.phase = state.players.length === n ? 'ready' : 'signup';
    commit();
  });

  // 用户报名；重名视为重新进入，不重复计数
  socket.on('register', ({ username }) => {
    const name = String(username || '').trim();
    if (!NAME_RE.test(name)) return fail(socket, '姓名仅支持汉字（1-10 个字）');
    if (state.players.includes(name)) {
      socket.emit('stateUpdate', publicState());
      return;
    }
    if (state.phase === 'idle') return fail(socket, '请等待管理员设置人数');
    if (state.phase !== 'signup') return fail(socket, state.phase === 'ready' ? '名额已满，无法报名' : '本轮分配已开始，无法报名');
    state.players.push(name);
    if (state.players.length === state.capacity) state.phase = 'ready';
    commit();
  });

  // 报名阶段撤销报名：本人可撤销自己，管理员可撤销任何人
  socket.on('unregister', ({ username, target }) => {
    const name = target || username;
    if (state.phase !== 'signup') return fail(socket, '只有报名阶段可以撤销报名');
    if (name !== username && !isAdmin(username)) return fail(socket, '只能撤销自己的报名');
    const idx = state.players.indexOf(name);
    if (idx === -1) return;
    state.players.splice(idx, 1);
    commit();
  });

  // 管理员开始本轮：服务端一次性随机定好角色，客户端点击时才揭晓
  socket.on('startRound', ({ username }) => {
    if (!isAdmin(username)) return fail(socket, '只有管理员可以开始分配');
    if (state.phase !== 'ready') return fail(socket, `还需 ${state.capacity - state.players.length} 人报名才能开始`);
    state.round += 1;
    state.assignments = computeAssignments();
    state.revealed = {};
    state.phase = 'reveal';
    commit();
  });

  // 用户点击自己的名字揭晓；管理员可代点任何人
  socket.on('reveal', ({ username, target }) => {
    const name = target || username;
    if (state.phase !== 'reveal') return fail(socket, '本轮分配尚未开始');
    if (!(name in state.assignments)) return fail(socket, `${name} 不在本轮名单中`);
    if (name !== username && !isAdmin(username)) return fail(socket, '只能点击自己的名字');
    if (name in state.revealed) {
      socket.emit('stateUpdate', publicState());
      return;
    }
    state.revealed[name] = state.assignments[name];
    io.emit('revealResult', { username: name, role: state.revealed[name] });
    commit();
  });

  // 管理员一键揭晓全部
  socket.on('revealAll', ({ username }) => {
    if (!isAdmin(username)) return fail(socket, '只有管理员可以揭晓全部');
    if (state.phase !== 'reveal') return fail(socket, '本轮分配尚未开始');
    Object.keys(state.assignments).forEach((n) => {
      if (!(n in state.revealed)) state.revealed[n] = state.assignments[n];
    });
    commit();
  });

  // 管理员结束本轮：记录历史、累计排除名单，进入下一轮
  socket.on('endRound', ({ username }) => {
    if (!isAdmin(username)) return fail(socket, '只有管理员可以结束本轮');
    if (state.phase !== 'reveal') return fail(socket, '本轮分配尚未开始');
    const roles = state.assignments;
    Object.keys(roles).forEach((n) => {
      if (!(n in state.revealed)) state.revealed[n] = roles[n];
    });
    const winners = Object.keys(roles).filter((n) => roles[n] !== '空');
    winners.forEach((n) => {
      if (!state.excluded.includes(n)) state.excluded.push(n);
      state.selectionCount[n] = (state.selectionCount[n] || 0) + 1;
    });
    state.history.push({
      round: state.round,
      cycle: state.cycle,
      at: new Date().toISOString(),
      players: state.players.slice(),
      roles: { ...roles },
      winners
    });
    // 所有人都至少中签一次 => 本次循环结束，清空排除名单进入下一循环
    if (state.players.every((n) => (state.selectionCount[n] || 0) >= 1)) {
      state.cycle += 1;
      state.excluded = [];
      state.selectionCount = {};
    }
    state.assignments = {};
    state.revealed = {};
    state.phase = 'ready';
    commit();
  });

  // 管理员重置名单：清空报名者与排除名单，开始新的循环（历史保留）
  socket.on('resetRoster', ({ username }) => {
    if (!isAdmin(username)) return fail(socket, '只有管理员可以重置名单');
    if (state.phase === 'reveal') return fail(socket, '请先结束本轮，再重置名单');
    if (state.history.length > 0) state.cycle += 1;
    state.players = [];
    state.excluded = [];
    state.selectionCount = {};
    state.phase = state.capacity >= MIN_CAPACITY ? 'signup' : 'idle';
    commit();
  });

  // 管理员清空历史记录，轮次/循环编号归零（名单与排除记录不变）
  socket.on('clearHistory', ({ username }) => {
    if (!isAdmin(username)) return fail(socket, '只有管理员可以清空历史');
    if (state.phase === 'reveal') return fail(socket, '请先结束本轮，再清空历史');
    state.history = [];
    state.round = 0;
    state.cycle = 1;
    commit();
  });

  socket.on('disconnect', () => {
    console.log('user disconnected:', socket.id);
  });
});

initStorage().finally(() => {
  server.listen(PORT, () => {
    console.log(`Server running on port ${PORT} (${mongo ? 'mongodb' : 'memory'})`);
  });
});
