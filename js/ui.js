/* ============================================================
 * ui.js — 全部 UI 渲染与交互
 * ============================================================ */

const UI = (() => {
  let currentId = null;          // 当前打开的会话 id
  const streams = new Map();     // msgId -> 渲染条目
  const aborts = new Set();      // 进行中的 AbortController
  let busy = false;              // 是否有AI流程进行中
  let regenTarget = null;        // 待重新生成的消息 id
  let handPick = null;           // 举手弹窗选中的参与者

  const $ = (sel) => document.querySelector(sel);

  // ============ 通用 ============

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function fmtTime(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function currentSession() { return Store.getSession(currentId); }

  function setBusy(b) {
    busy = b;
    const s = currentSession();
    const ended = !!(s && s.status === 'ended');
    $('#btn-interrupt').hidden = !b;
    $('#btn-send').disabled = b || ended;
    $('#input-box').disabled = b || ended;
  }

  function registerAbort(controller) {
    aborts.add(controller);
    controller.signal.addEventListener('abort', () => aborts.delete(controller));
  }

  function interruptAll() {
    for (const c of [...aborts]) c.abort();
    aborts.clear();
  }

  // ============ 轻量 Markdown（XSS 安全：先转义再生成标签） ============

  function escapeHtml(t) {
    return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function mdToHtml(src) {
    const lines = escapeHtml(String(src || '')).split(/\r?\n/);
    let html = '';
    let inCode = false, codeBuf = [], listBuf = null;

    const flushList = () => {
      if (listBuf) { html += '<ul>' + listBuf.map(i => '<li>' + i + '</li>').join('') + '</ul>'; listBuf = null; }
    };
    const inline = (t) => t
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');

    for (const line of lines) {
      if (/^```/.test(line.trim())) {
        if (inCode) { html += '<pre><code>' + codeBuf.join('\n') + '</code></pre>'; codeBuf = []; inCode = false; }
        else { flushList(); inCode = true; }
        continue;
      }
      if (inCode) { codeBuf.push(line); continue; }

      const h = line.match(/^(#{1,4})\s+(.*)/);
      if (h) { flushList(); const lv = Math.min(h[1].length + 2, 5); html += `<h${lv}>` + inline(h[2]) + `</h${lv}>`; continue; }

      const li = line.match(/^\s*[-*]\s+(.*)/) || line.match(/^\s*\d+[.、)]\s+(.*)/);
      if (li) { if (!listBuf) listBuf = []; listBuf.push(inline(li[1])); continue; }

      if (/^\s*(---|___|\*\*\*)\s*$/.test(line)) { flushList(); html += '<hr>'; continue; }

      if (!line.trim()) { flushList(); continue; }

      flushList();
      html += '<p>' + inline(line) + '</p>';
    }
    if (inCode) html += '<pre><code>' + codeBuf.join('\n') + '</code></pre>';
    flushList();
    return html;
  }

  function copyText(t) {
    const done = () => setHint('已复制到剪贴板。');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).then(done).catch(() => fallbackCopy(t, done));
    } else fallbackCopy(t, done);
  }
  function fallbackCopy(t, done) {
    const ta = el('textarea');
    ta.value = t;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { alert('复制失败'); }
    ta.remove();
  }

  // ============ 侧栏：会话列表 ============

  function renderSessionList() {
    const list = $('#session-list');
    list.innerHTML = '';
    const sessions = [...Store.data.sessions].sort((a, b) =>
      ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) || (b.updatedAt - a.updatedAt));

    if (!sessions.length) {
      list.appendChild(el('div', 'muted', '还没有讨论，点击上方新建。'));
    }

    for (const s of sessions) {
      const item = el('div', 'session-item' + (s.id === currentId ? ' active' : ''));
      item.appendChild(el('div', 's-name', (s.pinned ? '📌 ' : '') + (s.favorite ? '⭐ ' : '') + s.name));
      const meta = el('div', 's-meta');
      const st = el('span', 'status-badge status-' + s.status,
        { active: '进行中', paused: '已暂停', ended: '已结束' }[s.status]);
      meta.appendChild(st);
      meta.appendChild(el('span', '', Modes.modeName(s.mode)));
      meta.appendChild(el('span', '', fmtTime(s.updatedAt)));
      item.appendChild(meta);

      item.onclick = () => openSession(s.id);
      item.oncontextmenu = (e) => showCtxMenu(e, s);
      list.appendChild(item);
    }
  }

  // ---------- 右键菜单 ----------

  function showCtxMenu(e, s) {
    e.preventDefault();
    closeCtxMenu();
    const menu = $('#ctx-menu');
    menu.innerHTML = '';
    const items = [
      [(s.pinned ? '📌 取消置顶' : '📌 置顶'), () => Store.updateSession(s.id, { pinned: !s.pinned })],
      [(s.favorite ? '⭐ 取消收藏' : '⭐ 收藏话题'), () => Store.updateSession(s.id, { favorite: !s.favorite })],
      ['📄 复制话题（新会话）', () => {
        const c = Store.cloneSession(s.id);
        if (c) openSession(c.id);
      }],
      ['🗑 删除', () => {
        if (!confirm(`删除讨论「${s.name}」？\n消息与相关收藏将被一并删除，不可恢复。`)) return;
        Store.removeSession(s.id);
        if (currentId === s.id) goHome();
        renderSessionList();
      }]
    ];
    for (const [label, fn] of items) {
      const it = el('div', 'ctx-item', label);
      it.onclick = () => { menu.hidden = true; fn(); renderSessionList(); };
      menu.appendChild(it);
    }
    menu.hidden = false;
    menu.style.left = Math.min(e.clientX, window.innerWidth - 190) + 'px';
    menu.style.top = Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 10) + 'px';
  }
  function closeCtxMenu() { $('#ctx-menu').hidden = true; }

  // ============ 主页 / 会话视图切换 ============

  function goHome() {
    currentId = null;
    $('#session-view').hidden = true;
    $('#home-view').hidden = false;
    Store.setLastOpen('');
    renderSessionList();
  }

  function openSession(id) {
    const s = Store.getSession(id);
    if (!s) return goHome();
    currentId = id;
    Store.setLastOpen(id);
    $('#home-view').hidden = true;
    $('#session-view').hidden = false;

    // 顶栏
    $('#session-topic').textContent = s.topic || s.name;
    const badge = $('#session-mode-badge');
    badge.textContent = Modes.modeName(s.mode) + (s.userRole ? ' · 你是' + Modes.userRoleName(s.mode, s.userRole) : '');
    renderStatus(s);
    $('#btn-pause').textContent = s.status === 'paused' ? '继续' : '暂停';
    $('#answer-style').value = s.style || 'normal';

    renderMessages(s);
    renderHands(s);
    renderExtraControls(s);
    updatePhaseHint(s);
    setBusy(false);
    renderSessionList();
    scrollBottom(true);
  }

  /** 流程结束后刷新动态区域（不重绘消息流，保护流式节点） */
  function refreshView() {
    const s = currentSession();
    if (!s) return;
    renderStatus(s);
    $('#btn-pause').textContent = s.status === 'paused' ? '继续' : '暂停';
    renderHands(s);
    renderExtraControls(s);
  }

  function renderStatus(s) {
    const elStatus = $('#session-status');
    elStatus.textContent = { active: '进行中', paused: '已暂停', ended: '已结束' }[s.status];
    elStatus.className = 'status-badge status-' + s.status;
  }

  function updatePhaseHint(s) {
    if (s.status === 'ended') { setHint('讨论已结束。'); return; }
    if (s.state.phase === 'await_first') { setHint('请先发言 —— 你的第一条消息将正式开启讨论。'); return; }
    const hands = (s.state.hands || []);
    if (s.mode === 'brainstorm' && hands.length) { setHint(`${hands.length} 个 AI 举手待点名。`); return; }
    setHint('');
  }

  function setHint(text) {
    const hint = $('#phase-hint');
    hint.textContent = text;
  }

  // ---------- 消息流 ----------

  function renderMessages(s) {
    const flow = $('#message-flow');
    flow.innerHTML = '';
    for (const m of s.messages) {
      flow.appendChild(buildMsgEl(s, m, m.content));
    }
  }

  function senderNameOf(s, m) {
    if (m.type === 'user') return '你';
    if (m.type === 'summary') return '📋 总结';
    if (m.type === 'recap') return '📖 前情提要';
    if (m.senderId === 'system') return '系统';
    const p = s.participants.find(x => x.id === m.senderId);
    return p ? p.name : 'AI';
  }

  function senderColor(s, senderId) {
    const p = s.participants.find(x => x.id === senderId);
    return p ? p.color : '#4f6ef2';
  }

  function buildMsgEl(s, m, content) {
    const wrap = el('div', 'msg ' + (m.type === 'user' ? 'user'
      : m.type === 'speech' ? 'ai' : 'system-msg' + (m.type === 'summary' ? ' summary-msg' : m.type === 'recap' ? ' recap-msg' : '')));

    const head = el('div', 'msg-head');
    head.appendChild(el('span', 'sender', senderNameOf(s, m)));
    head.appendChild(el('span', '', fmtTime(m.ts)));
    if (m.type === 'speech') {
      const p = s.participants.find(x => x.id === m.senderId);
      if (p) wrap.style.setProperty('--accent', p.color);
    }
    wrap.appendChild(head);

    const bubble = el('div', 'bubble md');
    bubble.innerHTML = mdToHtml(content || '');
    wrap.appendChild(bubble);

    // 操作条：复制 / 重新生成 / 收藏
    const bar = el('div', 'msg-actions');
    bar.appendChild(actionBtn('复制', () => copyText(m.content || '')));
    if (m.type === 'speech' && m.meta && m.meta.kind) {
      bar.appendChild(actionBtn('↻ 重新生成', (ev) => showRegenPop(m.id, ev)));
    }
    const favBtn = actionBtn(Store.isFavMessage(m.id) ? '★ 已收藏' : '☆ 收藏', () => {
      const on = Store.toggleFavMessage(s.id, m.id);
      favBtn.textContent = on ? '★ 已收藏' : '☆ 收藏';
      setHint(on ? '已收藏该发言，可在「⭐ 收藏夹 → 收藏发言」查看。' : '已取消收藏。');
    });
    bar.appendChild(favBtn);
    wrap.appendChild(bar);

    wrap.dataset.msgId = m.id;
    return wrap;
  }

  function actionBtn(label, onClick) {
    const b = el('button', '', label);
    b.type = 'button';
    b.onclick = (ev) => { ev.stopPropagation(); onClick(ev); };
    return b;
  }

  function appendMsg(m) {
    const s = currentSession();
    const flow = $('#message-flow');
    const node = buildMsgEl(s, m, m.content);
    flow.appendChild(node);
    scrollBottom();
    return node;
  }

  function scrollBottom() {
    const flow = $('#message-flow');
    flow.scrollTop = flow.scrollHeight;
  }

  // ---------- 重新生成 ----------

  function showRegenPop(msgId, ev) {
    regenTarget = msgId;
    const pop = $('#regen-pop');
    pop.hidden = false;
    pop.style.left = Math.min(ev.clientX, window.innerWidth - 300) + 'px';
    pop.style.top = Math.min(ev.clientY + 10, window.innerHeight - 60) + 'px';
  }

  function doRegen(styleKey) {
    $('#regen-pop').hidden = true;
    const s = currentSession();
    const msgId = regenTarget;
    if (!s || !msgId) return;
    App.runFlow(() => Modes.regenMessage(Store.getSession(s.id), msgId, App.hooks, styleKey));
  }

  // ---------- 流式渲染 ----------
  // 生成中：打字机效果；生成完毕：立即整段 Markdown 显示

  function startStream(msg) {
    // 重新生成时消息节点已存在 → 复用
    let node = document.querySelector(`#message-flow [data-msg-id="${msg.id}"]`);
    if (!node) {
      node = appendMsg(msg);
    } else {
      const b = node.querySelector('.bubble');
      b.classList.remove('md');
      b.innerHTML = '';
    }
    const bubble = node.querySelector('.bubble');
    const entry = { buffer: '', shown: 0, done: false, bubble, node, timer: null };
    bubble.classList.add('cursor-blink');
    streams.set(msg.id, entry);
    setBusy(true);
    entry.timer = setInterval(() => pump(entry), 30);
  }

  function onStreamDelta(msgId, full) {
    const entry = streams.get(msgId);
    if (entry) entry.buffer = full;
  }

  function endStream(msgId, finalText) {
    const entry = streams.get(msgId);
    if (!entry) return;
    entry.buffer = finalText || entry.buffer;
    entry.done = true;
    clearInterval(entry.timer);
    entry.bubble.classList.remove('cursor-blink');
    entry.bubble.classList.add('md');
    entry.bubble.innerHTML = mdToHtml(entry.buffer);
    streams.delete(msgId);
    if (streams.size === 0) setBusy(false);
    scrollBottom();
  }

  function pump(entry) {
    if (entry.done) return;
    const remain = entry.buffer.length - entry.shown;
    if (remain <= 0) return;
    // 打字速度自适应：剩余越多越快，约1.5~3秒追上生成进度
    const step = Math.max(2, Math.ceil(remain / 25));
    entry.shown += step;
    entry.bubble.textContent = entry.buffer.slice(0, entry.shown);
    scrollBottom();
  }

  // ---------- 举手卡片 ----------

  function renderHands(s) {
    const bar = $('#hand-raise-bar');
    const cards = $('#hand-cards');
    const hands = (s.state && s.state.hands) || [];
    bar.hidden = !(s.mode === 'brainstorm' && hands.length && s.status !== 'ended');
    cards.innerHTML = '';
    for (const h of hands) {
      const p = s.participants.find(x => x.id === h.agentId);
      if (!p) continue;
      const card = el('div', 'hand-card');
      card.appendChild(el('div', 'h-name', '🙋 ' + p.name));
      card.appendChild(el('div', 'muted', h.brief));
      card.onclick = () => showHandModal(p, h.brief);
      cards.appendChild(card);
    }
  }

  function showHandModal(participant, brief) {
    handPick = participant;
    $('#hand-modal-name').textContent = '🙋 ' + participant.name + ' 想说：';
    $('#hand-modal-brief').textContent = brief;
    $('#modal-hand').hidden = false;
  }

  // ---------- 模式附加按钮 ----------

  function renderExtraControls(s) {
    const box = $('#extra-controls');
    box.innerHTML = '';
    if (!s || s.status === 'ended') return;

    if (s.mode === 'brainstorm') {
      const btn = el('button', 'btn btn-ghost btn-sm', '发起举手');
      btn.onclick = () => App.runFlow(() => Modes.brainstorm.startHandRaise(currentSession(), App.hooks));
      box.appendChild(btn);

      const btn2 = el('button', 'btn btn-ghost btn-sm', '重新第一轮');
      btn2.title = '让所有 AI 重新独立发表一轮第一轮观点';
      btn2.onclick = () => {
        if (!confirm('重新开始第一轮？所有 AI 将再次独立发言（互不可见）。')) return;
        Store.updateState(s.id, { currentRound: 0 });
        App.runFlow(() => Modes.brainstorm.startRound1(Store.getSession(s.id), App.hooks));
      };
      box.appendChild(btn2);
    }

    if (s.mode === 'debate') {
      const btn = el('button', 'btn btn-primary btn-sm', '下一回合');
      btn.onclick = () => App.runFlow(() => Modes.debate.nextTurn(currentSession(), App.hooks));
      box.appendChild(btn);
    }

    if (s.mode === 'sixhats') {
      const idx = Math.min(s.state.hatIndex || 0, Modes.HATS.length - 1);
      const hat = Modes.HATS[idx];
      box.appendChild(el('span', 'muted', `🎩 ${hat.name}`));
      if (idx < Modes.HATS.length - 1) {
        const btn = el('button', 'btn btn-primary btn-sm', '进入下一顶帽子 →');
        btn.title = '由你确认后才切换帽子，AI 不会自行推进';
        btn.onclick = () => App.runFlow(() => Modes.sixhats.nextHat(currentSession(), App.hooks));
        box.appendChild(btn);
      }
    }
  }

  // ---------- 收藏夹 ----------

  function openFavs() {
    renderFavSessions();
    renderFavMessages();
    switchFavTab('fav-sessions');
    $('#modal-favs').hidden = false;
  }

  function switchFavTab(id) {
    document.querySelectorAll('.fav-tab').forEach(b => b.classList.toggle('active', b.dataset.favtab === id));
    $('#fav-sessions').hidden = id !== 'fav-sessions';
    $('#fav-messages').hidden = id !== 'fav-messages';
  }

  function renderFavSessions() {
    const box = $('#fav-sessions');
    box.innerHTML = '';
    const list = Store.data.sessions.filter(s => s.favorite);
    if (!list.length) { box.appendChild(el('p', 'muted', '还没有收藏话题。在左侧栏右键会话即可收藏。')); return; }
    for (const s of list) {
      const item = el('div', 'fav-item');
      item.appendChild(el('div', 'fi-name', (s.pinned ? '📌 ' : '') + '⭐ ' + s.name));
      item.appendChild(el('div', 'muted', Modes.modeName(s.mode) + ' · 更新于 ' + fmtTime(s.updatedAt)));
      item.onclick = () => { $('#modal-favs').hidden = true; openSession(s.id); };
      box.appendChild(item);
    }
  }

  function renderFavMessages() {
    const box = $('#fav-messages');
    box.innerHTML = '';
    const list = Store.data.favMessages || [];
    if (!list.length) { box.appendChild(el('p', 'muted', '还没有收藏发言。悬停任意消息点「☆ 收藏」。')); return; }
    for (const f of list) {
      const item = el('div', 'fav-item');
      item.appendChild(el('div', 'fi-name', `【${f.sender}】${f.sessionName}`));
      const c = el('div', 'fi-content');
      c.textContent = f.content.length > 140 ? f.content.slice(0, 140) + '…' : f.content;
      item.appendChild(c);
      const ops = el('div', 'fi-ops');
      const go = el('button', 'btn btn-ghost btn-sm', '查看原文');
      go.onclick = (ev) => {
        ev.stopPropagation();
        $('#modal-favs').hidden = true;
        jumpToMessage(f.sessionId, f.msgId);
      };
      const rm = el('button', 'btn btn-ghost btn-sm', '取消收藏');
      rm.onclick = (ev) => { ev.stopPropagation(); Store.toggleFavMessage(f.sessionId, f.msgId); renderFavMessages(); };
      ops.append(go, rm);
      item.appendChild(ops);
      box.appendChild(item);
    }
  }

  function jumpToMessage(sid, mid) {
    if (!Store.getSession(sid)) { alert('原会话已被删除'); return; }
    openSession(sid);
    requestAnimationFrame(() => {
      const node = document.querySelector(`#message-flow [data-msg-id="${mid}"]`);
      if (node) {
        node.scrollIntoView({ block: 'center' });
        node.classList.add('flash');
        setTimeout(() => node.classList.remove('flash'), 2200);
      }
    });
  }

  // ---------- 新建讨论弹窗 ----------

  const ROLE_MAP = {
    brainstorm: [['participant', '参与者'], ['summarizer', '总结者']],
    debate: [['audience', '观众'], ['debater', '辩手']]
  };

  function openNewModal(prefillTopic) {
    if (!Store.data.apiConfigs.some(c => c.apiKey)) {
      alert('请先在「设置 → API 配置」里添加至少一个 API 配置（填好 Key）。');
      openSettings();
      return;
    }
    $('#new-topic').value = prefillTopic || '';
    $('#new-mode').value = 'brainstorm';
    $('#new-hat-style').value = 'recorder';
    syncModeFields();
    $('#modal-new').hidden = false;
  }

  function syncModeFields() {
    const mode = $('#new-mode').value;
    $('#field-hat-style').hidden = mode !== 'sixhats';
    renderRoleOptions();
    renderNewParticipants();
  }

  function renderRoleOptions() {
    const mode = $('#new-mode').value;
    const sel = $('#new-user-role');
    sel.innerHTML = '';
    for (const [val, label] of (ROLE_MAP[mode] || [['', '—']])) {
      const opt = el('option', '', label);
      opt.value = val;
      sel.appendChild(opt);
    }
    // 辩论模式下若用户是辩手，追加立场选择
    let stance = document.getElementById('new-user-stance');
    if (mode === 'debate') {
      if (!stance) {
        stance = document.createElement('select');
        stance.id = 'new-user-stance';
        stance.style.marginTop = '6px';
        $('#new-user-role').after(stance);
      }
      stance.innerHTML = '<option value="pro">你的立场：正方</option><option value="con">你的立场：反方</option>';
      stance.hidden = $('#new-user-role').value !== 'debater';
    } else if (stance) stance.remove();
  }

  function renderNewParticipants() {
    const box = $('#new-participants');
    const mode = $('#new-mode').value;
    box.innerHTML = '';
    addParticipantRow();
    if (mode !== 'sixhats') addParticipantRow();
    // 辅助思考模式只需一个引导 AI
    $('#btn-add-participant').hidden = mode === 'sixhats';
    $('#participants-label').textContent = mode === 'sixhats'
      ? '引导 AI（辅助思考模式只需一个 AI）'
      : '参与者（至少 1 个 AI）';
  }

  function addParticipantRow(preset) {
    const mode = $('#new-mode').value;
    const row = el('div', 'participant-row');
    const nameInput = el('input');
    nameInput.type = 'text';
    nameInput.placeholder = mode === 'sixhats' ? '思考教练的名字' : '名字（如：正方一辩）';
    nameInput.value = preset?.name || '';

    const cfgSel = el('select');
    cfgSel.innerHTML = '<option value="">选择 API 配置…</option>' +
      Store.data.apiConfigs.map(c => `<option value="${c.id}">${c.name}（${c.model || c.type}）</option>`).join('');
    if (preset?.apiConfigId) cfgSel.value = preset.apiConfigId;

    const stanceSel = el('select');
    stanceSel.className = 'stance-sel';
    stanceSel.innerHTML = '<option value="pro">正方</option><option value="con">反方</option>';
    stanceSel.hidden = $('#new-mode').value !== 'debate';
    if (preset?.stance) stanceSel.value = preset.stance;

    const del = el('button', 'btn btn-ghost btn-sm', '✕');
    del.hidden = mode === 'sixhats';
    del.onclick = () => row.remove();

    row.append(nameInput, cfgSel, stanceSel, del);
    $('#new-participants').appendChild(row);
  }

  function submitNewSession() {
    const topic = $('#new-topic').value.trim();
    if (!topic) { alert('请填写讨论主题'); return; }
    const mode = $('#new-mode').value;
    const userRole = $('#new-user-role').value;
    const stanceEl = document.getElementById('new-user-stance');

    const rows = [...document.querySelectorAll('#new-participants .participant-row')];
    const participants = [];
    for (const row of rows) {
      const [nameInput, cfgSel, stanceSel] = row.children;
      const name = nameInput.value.trim();
      const apiConfigId = cfgSel.value;
      if (!name || !apiConfigId) continue;
      participants.push({ name, apiConfigId, stance: stanceSel && !stanceSel.hidden ? stanceSel.value : '' });
    }
    if (!participants.length) { alert('请至少添加一个有效的 AI 参与者（名字 + API配置）'); return; }

    // 辩论模式：正反方都要有人（AI 或用户辩手）
    if (mode === 'debate') {
      const userStance = stanceEl && !stanceEl.hidden ? stanceEl.value : null;
      const proCount = participants.filter(p => p.stance === 'pro').length + (userStance === 'pro' ? 1 : 0);
      const conCount = participants.filter(p => p.stance === 'con').length + (userStance === 'con' ? 1 : 0);
      if (!proCount || !conCount) {
        alert('辩论模式需要正方和反方都有参与者（可在参与者行选择立场；若你是辩手，你的立场也算一方）');
        return;
      }
    }

    const session = Store.createSession({
      name: topic.slice(0, 20),
      topic, mode, userRole,
      hatStyle: mode === 'sixhats' ? $('#new-hat-style').value : undefined,
      participants,
      userStance: stanceEl && !stanceEl.hidden ? stanceEl.value : undefined
    });
    $('#modal-new').hidden = true;
    $('#home-topic').value = '';
    // 不自动开始：等用户先发言
    openSession(session.id);
  }

  /** AI 提炼主题：把长描述压缩成一句议题 */
  async function distillTopic() {
    const raw = $('#new-topic').value.trim();
    if (!raw) { alert('请先输入主题描述'); return; }
    if (raw.length <= 25) { alert('主题已经很短了，无需提炼。'); return; }
    const cfg = Store.data.apiConfigs.find(c => c.apiKey);
    if (!cfg) { alert('没有可用的 API 配置（需填好 Key）'); return; }

    const btn = $('#btn-distill');
    btn.disabled = true;
    btn.textContent = '提炼中…';
    try {
      const out = await APIChat.chat(cfg, [
        { role: 'system', content: '你是会议助理。把用户给出的较长主题描述提炼成一句20字以内的讨论议题（适合作为辩题或头脑风暴主题）。只输出议题本身，不要引号、句号或任何解释。' },
        { role: 'user', content: raw }
      ], {
        onRetryStatus: (status) => { btn.textContent = `繁忙(${status})，自动重试中…`; }
      });
      const t = out.trim().replace(/^["'「『【]+|["'」』】]+$/g, '').replace(/[。.]+$/, '');
      if (t) $('#new-topic').value = t;
      else alert('AI 没有返回有效主题，请手动修改。');
    } catch (e) {
      alert('提炼失败：' + e.message);
    }
    btn.disabled = false;
    btn.textContent = '✨ AI 提炼';
  }

  // ---------- 设置弹窗 ----------

  function openSettings() {
    renderApiConfigs();
    $('#modal-settings').hidden = false;
  }

  function renderApiConfigs() {
    const box = $('#apiconfig-list');
    box.innerHTML = '';
    if (!Store.data.apiConfigs.length) {
      box.appendChild(el('p', 'muted', '还没有 API 配置。点击下方添加，填入你申请的 API Key。'));
    }
    for (const c of Store.data.apiConfigs) {
      box.appendChild(buildApiConfigCard(c));
    }
  }

  function buildApiConfigCard(c) {
    const card = el('div', 'apiconfig-card');
    const head = el('div', 'acf-head');
    head.appendChild(el('b', '', c.name || '未命名'));
    const delBtn = el('button', 'btn btn-danger btn-sm', '删除');
    delBtn.onclick = () => {
      if (confirm(`删除配置「${c.name}」？`)) { Store.removeApiConfig(c.id); renderApiConfigs(); }
    };
    head.appendChild(delBtn);
    card.appendChild(head);

    const grid = el('div', 'apiconfig-grid');

    function field(labelText, input) {
      const f = el('label', 'field' + (labelText.includes('Base') ? ' wide' : ''));
      f.appendChild(el('span', '', labelText));
      f.appendChild(input);
      return f;
    }

    const nameIn = el('input'); nameIn.type = 'text'; nameIn.value = c.name;
    nameIn.onchange = () => Store.updateApiConfig(c.id, { name: nameIn.value });

    const typeSel = el('select');
    typeSel.innerHTML = `
      <option value="openai">OpenAI 兼容（DeepSeek/Kimi/通义等）</option>
      <option value="claude">Claude</option>
      <option value="custom">自定义（OpenAI 兼容格式）</option>`;
    typeSel.value = c.type;
    typeSel.onchange = () => { Store.updateApiConfig(c.id, { type: typeSel.value }); renderApiConfigs(); };

    const baseIn = el('input'); baseIn.type = 'text';
    baseIn.placeholder = c.type === 'claude' ? 'https://api.anthropic.com（一般不用改）'
      : 'https://api.deepseek.com（不含 /chat/completions）';
    baseIn.value = c.baseURL || '';
    baseIn.onchange = () => Store.updateApiConfig(c.id, { baseURL: baseIn.value.trim() });

    const keyIn = el('input'); keyIn.type = 'password';
    keyIn.placeholder = 'sk-…';
    keyIn.value = c.apiKey || '';
    keyIn.onchange = () => Store.updateApiConfig(c.id, { apiKey: keyIn.value.trim() });

    const modelIn = el('input'); modelIn.type = 'text';
    modelIn.placeholder = '如 deepseek-chat / moonshot-v1-8k / claude-sonnet-4-5';
    modelIn.value = c.model || '';
    modelIn.onchange = () => Store.updateApiConfig(c.id, { model: modelIn.value.trim() });

    grid.append(
      field('名称', nameIn),
      field('类型', typeSel),
      field('Base URL', baseIn),
      field('API Key', keyIn),
      field('模型', modelIn)
    );
    card.appendChild(grid);
    return card;
  }

  // ============ 输入提交 ============

  function submitInput() {
    const s = currentSession();
    if (!s) return;
    if (s.status === 'ended') { alert('讨论已结束，无法继续发言。'); return; }
    const text = $('#input-box').value.trim();
    if (!text) return;
    $('#input-box').value = '';

    appendMsg({ id: 'tmp-' + Date.now(), ts: Date.now(), type: 'user', senderId: 'user', content: text });

    App.runFlow(async () => {
      const fresh = Store.getSession(s.id);
      if (fresh.mode === 'brainstorm') await Modes.brainstorm.onUserMessage(fresh, text, App.hooks);
      else if (fresh.mode === 'debate') await Modes.debate.onUserMessage(fresh, text, App.hooks);
      else if (fresh.mode === 'sixhats') await Modes.sixhats.onUserMessage(fresh, text, App.hooks);
    });
  }

  // ============ 绑定事件 ============

  function bind() {
    // 侧栏
    $('#btn-new-session').onclick = () => openNewModal();
    $('#btn-settings').onclick = openSettings;
    $('#btn-favs').onclick = openFavs;
    $('#btn-hide-sidebar').onclick = () => document.body.classList.add('sb-collapsed');
    $('#btn-show-sidebar').onclick = () => document.body.classList.remove('sb-collapsed');

    // 导入
    $('#btn-import').onclick = () => $('#file-import').click();
    $('#file-import').onchange = (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const s = Store.importSession(reader.result);
          alert('导入成功！');
          openSession(s.id);
        } catch (err) {
          alert('导入失败：' + err.message);
        }
      };
      reader.readAsText(file);
      e.target.value = '';
    };

    // 主页
    $('#btn-home-create').onclick = () => openNewModal($('#home-topic').value.trim());
    $('#home-topic').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) openNewModal($('#home-topic').value.trim());
    });

    // 新建弹窗
    $('#new-mode').onchange = syncModeFields;
    $('#new-user-role').onchange = renderRoleOptions;
    $('#btn-add-participant').onclick = () => addParticipantRow();
    $('#btn-create-session').onclick = submitNewSession;
    $('#btn-distill').onclick = distillTopic;

    // 输入区
    $('#btn-send').onclick = submitInput;
    $('#input-box').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitInput(); }
    });
    $('#btn-interrupt').onclick = () => {
      interruptAll();
    };
    $('#answer-style').onchange = (e) => {
      const s = currentSession();
      if (s) {
        Store.updateSession(s.id, { style: e.target.value });
        const name = { normal: '正常', detailed: '详细', brief: '概括' }[e.target.value];
        setHint(`回答风格已切换为「${name}」（仅本会话生效）。`);
      }
    };

    // 顶栏
    $('#btn-pause').onclick = () => {
      const s = currentSession();
      if (!s || s.status === 'ended') return;
      const to = s.status === 'active' ? 'paused' : 'active';
      Store.updateSession(s.id, { status: to });
      $('#btn-pause').textContent = to === 'paused' ? '继续' : '暂停';
      renderStatus(Store.getSession(s.id));
      renderSessionList();
      setHint(to === 'paused' ? '已暂停。可点「前情提要」生成摘要，随时继续。' : '已继续。');
    };
    $('#btn-summary').onclick = () => {
      const s = currentSession();
      if (!s) return;
      App.runFlow(() => Modes.summarize(Store.getSession(s.id), App.hooks));
    };
    $('#btn-end').onclick = () => {
      const s = currentSession();
      if (!s || s.status === 'ended') return;
      if (!confirm('确定结束这场讨论？结束后不可再发言。\n（如需总结可先点「总结」，不影响结束）')) return;
      interruptAll();
      Modes.endSession(Store.getSession(s.id));
      openSession(s.id);
      renderSessionList();
      setHint('讨论已结束。可用「导出」保存存档。');
    };
    $('#btn-export').onclick = () => Store.exportSession(currentId);
    $('#btn-recap').onclick = () => {
      const s = currentSession();
      if (!s) return;
      App.runFlow(() => Modes.recap(Store.getSession(s.id), App.hooks));
    };

    // 举手弹窗
    $('#btn-call-on').onclick = () => {
      $('#modal-hand').hidden = true;
      if (!handPick) return;
      const agentId = handPick.id;
      App.runFlow(() => Modes.brainstorm.callAgent(currentSession(), agentId, App.hooks));
    };

    // 重新生成气泡
    document.querySelectorAll('#regen-pop [data-style]').forEach(b => {
      b.onclick = () => doRegen(b.dataset.style);
    });

    // 收藏夹 tab
    document.querySelectorAll('.fav-tab').forEach(btn => {
      btn.onclick = () => switchFavTab(btn.dataset.favtab);
    });

    // 弹窗通用关闭
    document.querySelectorAll('.modal-close').forEach(btn => {
      btn.onclick = () => { $('#' + btn.dataset.close).hidden = true; };
    });
    document.querySelectorAll('.modal').forEach(m => {
      m.addEventListener('click', (e) => { if (e.target === m) m.hidden = true; });
    });

    // 设置弹窗 tab
    document.querySelectorAll('.tab-btn:not(.fav-tab)').forEach(btn => {
      btn.onclick = () => {
        document.querySelectorAll('.tab-btn:not(.fav-tab)').forEach(b => b.classList.toggle('active', b === btn));
        document.querySelectorAll('#modal-settings .tab-panel').forEach(p => p.hidden = p.id !== btn.dataset.tab);
      };
    });
    $('#btn-add-apiconfig').onclick = () => {
      Store.addApiConfig({ name: '新配置' });
      renderApiConfigs();
    };

    // 全局点击：关闭右键菜单 / 重新生成气泡
    document.addEventListener('click', (e) => {
      const menu = $('#ctx-menu');
      if (!menu.hidden && !menu.contains(e.target)) menu.hidden = true;
      const pop = $('#regen-pop');
      if (!pop.hidden && !pop.contains(e.target)) pop.hidden = true;
    });
  }

  // ============ 导出 ============

  return {
    bind, renderSessionList, openSession, goHome, refreshView,
    currentSession, currentId: () => currentId,
    startStream, onStreamDelta, endStream, setHint, registerAbort, setBusy,
    renderHands, scrollBottom,
    get isBusy() { return busy; }
  };
})();
