import React, { useState, useEffect } from 'react';
import io from 'socket.io-client';
import { User, LogOut, Play, Users, Eye, CheckCircle, RotateCcw, Trash2 } from 'lucide-react';

const getBackendUrl = () => {
  let url = (import.meta.env.VITE_BACKEND_URL || '').trim();
  const hostname = window.location.hostname;
  // 环境变量不是完整域名时忽略，按前端自身域名推导后端地址
  if (!url.includes('.')) {
    url = hostname.includes('onrender.com')
      ? hostname.replace('-frontend', '-backend')
      : 'http://localhost:3001';
  }
  if (!url.startsWith('http')) {
    return `https://${url}`;
  }
  return url;
};

const BACKEND_ADDR = getBackendUrl();
const socket = io(BACKEND_ADDR, {
  transports: ['polling', 'websocket'],
  autoConnect: true,
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1000,
  timeout: 20000
});

const MIN_CAPACITY = 7;
const ROLE_TEXT = { '主': '主席', '正': '正方', '反': '反方', '空': '空' };

const EMPTY_STATE = {
  phase: 'idle',
  capacity: 0,
  players: [],
  round: 0,
  cycle: 1,
  revealed: {},
  excluded: [],
  history: []
};

const ROLE_CLASS = { '主': 'zhu', '正': 'zheng', '反': 'fan', '空': 'kong' };

const formatTime = (iso) => {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function App() {
  const [isConnected, setIsConnected] = useState(false);
  const [username, setUsername] = useState('');
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [capacityInput, setCapacityInput] = useState(20);
  const [gameState, setGameState] = useState(EMPTY_STATE);
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null);

  const isAdmin = username === 'ad';
  const isRegistered = gameState.players.includes(username);

  useEffect(() => {
    socket.on('connect', () => setIsConnected(true));
    socket.on('disconnect', () => setIsConnected(false));
    socket.on('stateUpdate', (newState) => setGameState({ ...EMPTY_STATE, ...newState }));
    socket.on('revealResult', ({ username: name, role }) => {
      setToast({ name, role });
      setTimeout(() => setToast(null), 4000);
    });
    socket.on('errorMessage', (msg) => {
      setError(msg);
      setTimeout(() => setError(''), 3000);
    });

    const params = new URLSearchParams(window.location.search);
    const userParam = params.get('user');
    if (userParam) {
      setUsername(userParam);
      setIsLoggedIn(true);
    }

    return () => {
      socket.off('connect');
      socket.off('disconnect');
      socket.off('stateUpdate');
      socket.off('revealResult');
      socket.off('errorMessage');
    };
  }, []);

  const showError = (msg) => {
    setError(msg);
    setTimeout(() => setError(''), 3000);
  };

  const handleLogin = (e) => {
    e.preventDefault();
    const trimmedUsername = username.trim();
    const isChinese = /^[\u4e00-\u9fa5]+$/.test(trimmedUsername);
    if (!isChinese && trimmedUsername !== 'ad') {
      showError('请输入您的姓名！（仅支持汉字）');
      return;
    }
    if (trimmedUsername) setIsLoggedIn(true);
  };

  const handleSetCapacity = () => {
    const capacity = Number.parseInt(capacityInput, 10);
    if (Number.isNaN(capacity) || capacity < MIN_CAPACITY) {
      showError(`人数至少为 ${MIN_CAPACITY} 人`);
      return;
    }
    socket.emit('setCapacity', { username, capacity });
  };

  const handleRegister = () => socket.emit('register', { username });
  const handleUnregister = (target) => socket.emit('unregister', { username, target });
  const handleStartRound = () => socket.emit('startRound', { username });
  const handleReveal = (target) => socket.emit('reveal', { username, target });
  const handleRevealAll = () => socket.emit('revealAll', { username });
  const handleEndRound = () => socket.emit('endRound', { username });
  const handleResetRoster = () => {
    if (window.confirm('重置名单将清空当前报名者与本循环的排除记录（历史保留），确定吗？')) {
      socket.emit('resetRoster', { username });
    }
  };

  const handleClearHistory = () => {
    if (window.confirm('确定清空全部历史记录吗？')) {
      socket.emit('clearHistory', { username });
    }
  };

  const handleLogout = () => {
    setIsLoggedIn(false);
    setUsername('');
  };

  if (!isLoggedIn) {
    return (
      <div className="card">
        <h2 style={{ textAlign: 'center', marginBottom: '2rem' }}>辩论抽奖系统</h2>
        <form onSubmit={handleLogin} className="login-form">
          <input
            type="text"
            placeholder="请输入您的姓名"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
          />
          <button type="submit" className="btn btn-primary">进入系统</button>
        </form>
      </div>
    );
  }

  const { phase, capacity, players, revealed, excluded, history } = gameState;
  const registeredCount = players.length;
  const isFull = capacity > 0 && registeredCount === capacity;
  const revealedCount = Object.keys(revealed).length;
  const emptySlots = capacity > registeredCount ? capacity - registeredCount : 0;

  return (
    <div className="card">
      <header className="header">
        <div className="header-left">
          <User size={20} />
          <span className="header-name">{username}</span>
          {isAdmin && <span className="badge badge-admin">管理员</span>}
          <span className={`badge ${isConnected ? 'badge-ok' : 'badge-err'}`}>
            {isConnected ? '● 已连接' : '○ 连接中...'}
          </span>
        </div>
        <button onClick={handleLogout} className="btn btn-ghost">
          <LogOut size={18} /> 退出
        </button>
      </header>

      {error && <div className="alert alert-err">{error}</div>}
      {toast && (
        <div className={`alert toast role-${ROLE_CLASS[toast.role] || 'kong'}`}>
          {toast.name} 抽到：<strong>{toast.role}</strong>
        </div>
      )}

      <main>
        {/* 管理员控制区 */}
        {isAdmin && (
          <section className="panel admin-panel">
            {phase === 'idle' || phase === 'signup' || phase === 'ready' ? (
              <>
                <div className="admin-row">
                  <label>
                    参与人数
                    <input
                      type="number"
                      min={MIN_CAPACITY}
                      step={1}
                      value={capacityInput}
                      onChange={(e) => setCapacityInput(e.target.value)}
                    />
                  </label>
                  {phase === 'idle' ? (
                    <button onClick={handleSetCapacity} className="btn btn-primary" disabled={!isConnected}>
                      <Users size={18} /> 设置人数并开放报名
                    </button>
                  ) : (
                    <button onClick={handleSetCapacity} className="btn" disabled={!isConnected || Number(capacityInput) === capacity}>
                      修改人数
                    </button>
                  )}
                </div>
                <div className="admin-row">
                  <button
                    onClick={handleStartRound}
                    className="btn btn-primary"
                    disabled={!isConnected || !isFull}
                  >
                    <Play size={18} /> 开始第 {gameState.round + 1} 轮分配
                  </button>
                  {!isFull && <span className="hint">还需 {emptySlots} 人报名才能开始</span>}
                  {players.length > 0 && (
                    <button onClick={handleResetRoster} className="btn btn-danger">
                      <RotateCcw size={18} /> 重置名单
                    </button>
                  )}
                  {gameState.history.length > 0 && (
                    <button onClick={handleClearHistory} className="btn btn-danger">
                      <Trash2 size={18} /> 清空历史
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="admin-row">
                <button onClick={handleRevealAll} className="btn" disabled={!isConnected || revealedCount === players.length}>
                  <Eye size={18} /> 揭晓全部
                </button>
                <button onClick={handleEndRound} className="btn btn-primary" disabled={!isConnected}>
                  <CheckCircle size={18} /> 结束本轮，进入下一轮
                </button>
                <span className="hint">已揭晓 {revealedCount} / {players.length}</span>
              </div>
            )}
          </section>
        )}

        {/* 阶段提示 + 报名按钮 */}
        {phase === 'idle' ? (
          <div className="placeholder">
            {isAdmin ? '请先设置参与人数并开放报名' : '等待管理员设置人数...'}
          </div>
        ) : (
          <>
            <div className="status-row">
              <h3>
                {phase === 'reveal' ? `第 ${gameState.round} 轮 · 点击揭晓` : '报名名单'}
              </h3>
              <div className="status-info">
                <span>循环 {gameState.cycle}</span>
                <span>已报名 {registeredCount} / {capacity}</span>
                {phase !== 'reveal' && <span>本循环已中签 {excluded.length} 人</span>}
              </div>
            </div>

            {phase !== 'reveal' && !isAdmin && (
              <div className="action-row">
                {!isRegistered ? (
                  phase === 'signup' ? (
                    <button onClick={handleRegister} className="btn btn-primary btn-lg" disabled={!isConnected}>
                      <Users size={18} /> 我要报名
                    </button>
                  ) : (
                    <span className="hint">名额已满，本轮无法报名</span>
                  )
                ) : (
                  <span className="hint ok">
                    已报名，{phase === 'ready' ? '等待管理员开始分配' : '等待其他同学报名'}
                  </span>
                )}
              </div>
            )}

            <div className="player-grid">
              {players.map((name) => {
                const role = revealed[name];
                const isExcluded = excluded.includes(name);
                const canReveal = phase === 'reveal' && !role && (name === username || isAdmin);
                return (
                  <div
                    key={name}
                    className={`player ${role ? `revealed role-${ROLE_CLASS[role]}` : ''} ${isExcluded && phase !== 'reveal' ? 'excluded' : ''} ${name === username ? 'me' : ''}`}
                    onClick={() => canReveal && handleReveal(name)}
                  >
                    <div className="player-name">{name}</div>
                    {phase === 'reveal' ? (
                      role ? (
                        <div className="player-role">{role}<small>{ROLE_TEXT[role]}</small></div>
                      ) : (
                        <div className={`player-hint ${canReveal ? 'clickable' : ''}`}>
                          {canReveal ? '点击揭晓' : '待揭晓'}
                        </div>
                      )
                    ) : (
                      <div className={`tag ${isExcluded ? 'tag-warn' : 'tag-muted'}`}>
                        {isExcluded ? '本循环已中签' : '已报名'}
                      </div>
                    )}
                    {phase === 'signup' && (name === username || isAdmin) && (
                      <button className="link-btn" onClick={(e) => { e.stopPropagation(); handleUnregister(name); }}>
                        撤销
                      </button>
                    )}
                  </div>
                );
              })}
              {Array.from({ length: emptySlots }).map((_, i) => (
                <div key={`empty-${i}`} className="player empty">?</div>
              ))}
            </div>

            {phase === 'reveal' && !isAdmin && isRegistered && !revealed[username] && (
              <p className="hint center">请在上方点击自己的名字查看结果</p>
            )}
          </>
        )}

        {/* 历史记录 */}
        {history.length > 0 && (
          <section className="panel history-panel">
            <h3>历史轮次</h3>
            {history.slice().reverse().map((h) => (
              <div key={`${h.cycle}-${h.round}`} className="history-item">
                <div className="history-head">
                  <strong>循环 {h.cycle} · 第 {h.round} 轮</strong>
                  <span className="hint">{formatTime(h.at)} · 共 {h.players.length} 人</span>
                </div>
                <div className="history-roles">
                  {['主', '正', '反'].map((r) => (
                    <div key={r} className="history-role">
                      <span className={`role-pill role-${ROLE_CLASS[r]}`}>{r}</span>
                      {Object.keys(h.roles).filter((n) => h.roles[n] === r).join('、')}
                    </div>
                  ))}
                </div>
                <div className="history-players">本轮名单：{h.players.join('、')}</div>
              </div>
            ))}
          </section>
        )}
      </main>
    </div>
  );
}

export default App;
