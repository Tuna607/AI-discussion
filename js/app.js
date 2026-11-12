/* ============================================================
 * app.js — 应用入口：初始化 + Modes 需要的 hooks 实现
 * ============================================================ */

const App = (() => {

  // 防并发：同一时间只允许一个AI流程
  let running = false;

  async function runFlow(fn) {
    if (running) { alert('请等待当前流程完成，或点「打断」。'); return; }
    running = true;
    let aborted = false, errMsg = null;
    try {
      await fn();
      // 自动存档：每累计20条消息生成一次阶段概括（打断/出错时不做）
      const s = UI.currentSession();
      if (s && s.status !== 'ended') {
        try { await Modes.autoArchive(Store.getSession(s.id), hooks); }
        catch (e) { console.warn('自动存档失败', e); }
      }
    } catch (err) {
      if (err && (err.isAbortFlow || err.name === 'AbortError')) aborted = true;
      else { console.error(err); errMsg = (err && err.message) || String(err); }
    } finally {
      running = false;
      try { UI.setBusy(false); } catch (e) {}
      const s = UI.currentSession();
      if (s) { UI.refreshView(); UI.renderSessionList(); }
      if (aborted) UI.setHint('已打断。可悬停刚才的发言选择「↻ 重新生成」。');
      else if (errMsg) UI.setHint('⚠️ ' + errMsg);
    }
  }

  const hooks = {
    /** 开始一条流式消息 */
    startStream(msg) { UI.startStream(msg); },

    /** 流式增量 */
    onStreamDelta(msgId, full) { UI.onStreamDelta(msgId, full); },

    /** 流式结束 */
    endStream(msgId, finalText) { UI.endStream(msgId, finalText); },

    /** 底部提示 */
    setHint(text) { UI.setHint(text); },

    /** 更新举手卡片 */
    setHands(hands) {
      const s = UI.currentSession();
      if (!s) return;
      Store.updateState(s.id, { hands });
      s.state.hands = hands;
      UI.renderHands(s);
    },

    /** 注册可打断的控制器 */
    registerAbort(controller) { UI.registerAbort(controller); }
  };

  function init() {
    UI.bind();
    UI.renderSessionList();

    // 恢复上次打开的会话（没有则停留在主页）
    const last = Store.getLastOpen();
    const s = last && Store.getSession(last);
    if (s) UI.openSession(s.id);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  return { runFlow, hooks };
})();
