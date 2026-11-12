/* ============================================================
 * storage.js — 数据模型 + localStorage 自动保存 + JSON 导入导出
 * ============================================================ */

const Store = (() => {
  const KEY = 'ai-discuss-data-v1';
  const LAST_OPEN_KEY = 'ai-discuss-last-open';

  const PRESET_COLORS = ['#4f6ef2','#e05656','#2e9e4f','#e0a832','#9b59b6','#00b8d4','#ff7043','#6d4c41'];

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function blankData() {
    return { apiConfigs: [], sessions: [], favMessages: [] };
  }

  let data = load();

  // ---------- 读取 / 保存 ----------
  function load() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return { ...blankData(), ...parsed };
      }
    } catch (e) { console.warn('存档读取失败，使用空数据', e); }
    return blankData();
  }

  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(data));
    } catch (e) { console.error('存档保存失败', e); }
  }

  // ---------- 上次打开的会话 ----------
  function setLastOpen(id) {
    try { localStorage.setItem(LAST_OPEN_KEY, id); } catch (e) {}
  }
  function getLastOpen() {
    try { return localStorage.getItem(LAST_OPEN_KEY); } catch (e) { return null; }
  }

  // ---------- API 配置 ----------
  function addApiConfig(cfg) {
    const c = { id: uid(), name: '未命名', type: 'openai', baseURL: '', apiKey: '', model: '', ...cfg };
    data.apiConfigs.push(c);
    save();
    return c;
  }
  function updateApiConfig(id, patch) {
    const c = data.apiConfigs.find(x => x.id === id);
    if (c) { Object.assign(c, patch); save(); }
    return c;
  }
  function removeApiConfig(id) {
    data.apiConfigs = data.apiConfigs.filter(x => x.id !== id);
    save();
  }
  function getApiConfig(id) {
    return data.apiConfigs.find(x => x.id === id) || null;
  }

  // ---------- 会话 ----------
  /**
   * 创建会话（创建后不自动开始，等用户先发言）
   * @param {Object} o { name, mode, topic, userRole, userStance, hatStyle, participants: [{name, apiConfigId, stance}] }
   */
  function createSession(o) {
    const session = {
      id: uid(),
      name: o.name || o.topic || '未命名讨论',
      mode: o.mode,                          // brainstorm | debate | sixhats
      topic: o.topic || '',
      userRole: o.userRole || '',
      userStance: o.userStance || '',
      hatStyle: o.hatStyle || 'guide',       // 六帽引导风格: recorder | guide
      style: 'normal',                       // 会话级回答风格，互不影响
      status: 'active',                      // active | paused | ended
      pinned: false,
      favorite: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      participants: (o.participants || []).map((p, i) => ({
        id: uid(),
        name: p.name || ('AI-' + (i + 1)),
        color: PRESET_COLORS[i % PRESET_COLORS.length],
        apiConfigId: p.apiConfigId,
        stance: p.stance || ''
      })),
      messages: [],
      state: {
        phase: 'await_first',                // 等待用户第一条消息
        currentRound: 0,
        hands: [],
        hatIndex: 0,
        lastArchiveAt: 0                     // 上次自动概括存档的消息位置
      }
    };
    data.sessions.unshift(session);
    save();
    return session;
  }

  function getSession(id) {
    return data.sessions.find(s => s.id === id) || null;
  }

  function updateSession(id, patch) {
    const s = getSession(id);
    if (s) { Object.assign(s, patch, { updatedAt: Date.now() }); save(); }
    return s;
  }

  function updateState(id, patch) {
    const s = getSession(id);
    if (s) { Object.assign(s.state, patch); s.updatedAt = Date.now(); save(); }
    return s;
  }

  function removeSession(id) {
    data.sessions = data.sessions.filter(s => s.id !== id);
    data.favMessages = data.favMessages.filter(f => f.sessionId !== id);
    save();
  }

  /** 复制话题：仅复制初始配置与角色设置，不含消息 */
  function cloneSession(id) {
    const s = getSession(id);
    if (!s) return null;
    const c = createSession({
      name: s.name + '（副本）',
      topic: s.topic,
      mode: s.mode,
      userRole: s.userRole,
      userStance: s.userStance,
      hatStyle: s.hatStyle,
      participants: s.participants.map(p => ({
        name: p.name, apiConfigId: p.apiConfigId, stance: p.stance
      }))
    });
    return c;
  }

  // ---------- 消息 ----------
  function addMessage(sessionId, msg) {
    const s = getSession(sessionId);
    if (!s) return null;
    const m = {
      id: uid(),
      round: s.state.currentRound,
      senderId: msg.senderId || 'system',
      type: msg.type,          // speech | user | system | summary | recap | raise
      content: msg.content || '',
      meta: msg.meta || null,  // 重新生成所需的生成意图
      ts: Date.now()
    };
    s.messages.push(m);
    s.updatedAt = Date.now();
    save();
    return m;
  }

  function updateMessage(sessionId, msgId, patch) {
    const s = getSession(sessionId);
    if (!s) return;
    const m = s.messages.find(x => x.id === msgId);
    if (m) { Object.assign(m, patch); s.updatedAt = Date.now(); save(); }
  }

  function deleteMessage(sessionId, msgId) {
    const s = getSession(sessionId);
    if (!s) return;
    s.messages = s.messages.filter(x => x.id !== msgId);
    s.updatedAt = Date.now();
    save();
  }

  // ---------- 收藏 ----------
  function toggleFavMessage(sessionId, msgId) {
    const s = getSession(sessionId);
    const m = s && s.messages.find(x => x.id === msgId);
    if (!m) return false;
    const exist = data.favMessages.find(f => f.msgId === msgId);
    if (exist) {
      data.favMessages = data.favMessages.filter(f => f.msgId !== msgId);
      save();
      return false;
    }
    const sender = m.senderId === 'user' ? '你'
      : (s.participants.find(p => p.id === m.senderId) || {}).name || '系统';
    data.favMessages.unshift({
      msgId, sessionId,
      sessionName: s.name,
      sender,
      content: m.content,
      ts: m.ts
    });
    save();
    return true;
  }
  function isFavMessage(msgId) {
    return !!data.favMessages.find(f => f.msgId === msgId);
  }

  // ---------- 导入 / 导出 ----------
  function exportSession(id) {
    const s = getSession(id);
    if (!s) return;
    const blob = new Blob([JSON.stringify(s, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `AI讨论_${s.name.replace(/[\\/:*?"<>|]/g, '_')}_${new Date(s.updatedAt).toISOString().slice(0,10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  /** 导入会话 JSON（作为新会话插入） */
  function importSession(jsonText) {
    const obj = JSON.parse(jsonText);
    if (!obj || !obj.mode || !Array.isArray(obj.messages)) {
      throw new Error('文件格式不正确：缺少 mode 或 messages 字段');
    }
    const s = {
      ...obj,
      id: uid(),
      name: (obj.name || '导入的讨论') + '（导入）',
      status: obj.status === 'ended' ? 'ended' : 'paused',
      createdAt: obj.createdAt || Date.now(),
      updatedAt: Date.now()
    };
    data.sessions.unshift(s);
    save();
    return s;
  }

  return {
    get data() { return data; },
    save, uid,
    PRESET_COLORS,
    setLastOpen, getLastOpen,
    addApiConfig, updateApiConfig, removeApiConfig, getApiConfig,
    createSession, getSession, updateSession, updateState, removeSession, cloneSession,
    addMessage, updateMessage, deleteMessage,
    toggleFavMessage, isFavMessage,
    exportSession, importSession
  };
})();
