/* ============================================================
 * api.js — AI API 调用层
 * 支持：OpenAI 兼容接口 / Claude / 自定义
 * 统一入口：APIChat.chat(apiConfig, messages, { onDelta, signal })
 *   messages: [{ role: 'system'|'user'|'assistant', content }]
 *   onDelta(text): 流式回调，每收到一段增量文本调用一次
 *   signal: AbortSignal（打断用）
 * 返回：完整文本
 * ============================================================ */

const APIChat = (() => {

  // ---------- 错误诊断 ----------
  async function raiseHttpError(res, apiName) {
    const errText = await res.text().catch(() => '');
    let hint = '';
    switch (res.status) {
      case 400: hint = '请求被拒绝，最常见原因是「模型名」拼写错误，请检查模型名（如 deepseek-chat）'; break;
      case 401: hint = 'API Key 无效或未授权，请检查 Key 是否复制完整、是否有权限'; break;
      case 403: hint = '无权限访问，可能是 Key 权限不足或该服务不支持浏览器直连'; break;
      case 402: hint = '账户余额不足，请到该服务的开放平台充值后再试'; break;
      case 404: hint = '接口地址不存在，请检查 Base URL（不要带 /chat/completions 后缀）'; break;
      case 429:
        // 区分「配额用完」和「临时限流」
        hint = /quota|billing|plan/i.test(errText)
          ? '配额/免费额度已用完：免费层有每分钟与每日调用上限，多AI讨论请求较密集、容易触发。可等待额度重置（Gemini 每日额度通常北京时间次日下午刷新）、在服务方控制台开通按量付费，或在设置里换用其他 API 配置'
          : '请求太频繁触发限流，请稍等片刻再试（程序已自动重试过仍失败）';
        break;
      case 500: case 502: hint = '服务方服务器暂时故障（程序已自动重试过仍失败），请稍后再试'; break;
      case 503: hint = '模型当前过载/繁忙（程序已自动重试过仍失败），通常稍等几分钟后即可恢复'; break;
      case 504: hint = '服务方响应超时（程序已自动重试过仍失败），请稍后再试'; break;
    }
    throw new Error(`${apiName} 请求失败 (${res.status})${hint ? '：' + hint : ''}｜服务方返回：${errText.slice(0, 200)}`);
  }

  // ---------- 自动重试：限流(429)与临时故障(5xx) ----------
  const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
  const RETRY_DELAYS = [2000, 6000, 15000]; // 每次重试前等待

  function sleepInterruptible(ms, signal) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      if (signal) {
        const onAbort = () => {
          clearTimeout(t);
          const e = new Error('已打断'); e.name = 'AbortError';
          reject(e);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /**
   * fetch + 针对限流/过载的自动重试
   * onRetryStatus(status, attempt, waitMs): 每次准备重试时回调（用于界面提示）
   * 仅在尚未开始流式传输前重试（状态码阶段），流中断不会重复请求
   */
  async function fetchWithRetry(url, options, onRetryStatus) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(url, options);
      } catch (e) {
        throw e; // 网络错误 / 打断，交由调用方处理
      }
      if (res.ok || !RETRYABLE_STATUS.has(res.status) || attempt >= RETRY_DELAYS.length) {
        return res;
      }
      const wait = RETRY_DELAYS[attempt];
      if (onRetryStatus) onRetryStatus(res.status, attempt + 1, wait);
      await sleepInterruptible(wait, options.signal);
    }
  }

  function wrapNetworkError(e, baseURL) {
    return new Error(
      `网络请求失败（${e.message}）。常见原因：` +
      `① Base URL 填错（应为基础地址，如 DeepSeek 填 https://api.deepseek.com，不要带 /chat/completions）；` +
      `② 该服务不支持浏览器直接调用；③ 本机网络问题。当前 Base URL："${baseURL}"`
    );
  }

  // ---------- OpenAI 兼容（DeepSeek / Kimi / 通义千问 / OpenAI 等） ----------
  async function chatOpenAI(cfg, messages, opts) {
    const url = cfg.baseURL.replace(/\/+$/, '') + '/chat/completions';
    let res;
    try {
      res = await fetchWithRetry(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + cfg.apiKey
        },
        body: JSON.stringify({
          model: cfg.model,
          messages,
          stream: true
        }),
        signal: opts.signal
      }, opts.onRetryStatus);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw wrapNetworkError(e, cfg.baseURL);
    }
    if (!res.ok) await raiseHttpError(res, 'API');
    return readSSE(res, (json) => {
      const d = json.choices?.[0]?.delta?.content;
      return typeof d === 'string' ? d : '';
    }, opts);
  }

  // ---------- Claude ----------
  async function chatClaude(cfg, messages, opts) {
    // 分离 system
    const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    const rest = messages.filter(m => m.role !== 'system');

    const url = (cfg.baseURL || 'https://api.anthropic.com').replace(/\/+$/, '') + '/v1/messages';
    let res;
    try {
      res = await fetchWithRetry(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': cfg.apiKey,
          'anthropic-version': '2023-06-01',
          'anthropic-dangerous-direct-browser-access': 'true'
        },
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: 4096,
          ...(system ? { system } : {}),
          messages: rest,
          stream: true
        }),
        signal: opts.signal
      }, opts.onRetryStatus);
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw wrapNetworkError(e, cfg.baseURL || 'https://api.anthropic.com');
    }
    if (!res.ok) await raiseHttpError(res, 'Claude API');
    return readSSE(res, (json) => {
      if (json.type === 'content_block_delta' && json.delta?.type === 'text_delta') {
        return json.delta.text || '';
      }
      return '';
    }, opts);
  }

  // ---------- 自定义（仍按 OpenAI 兼容格式，仅 URL 可完全自定义） ----------
  async function chatCustom(cfg, messages, opts) {
    return chatOpenAI(cfg, messages, opts);
  }

  // ---------- SSE 流解析 ----------
  async function readSSE(res, extract, opts) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let full = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // 按 SSE 事件分割
      const events = buffer.split('\n');
      buffer = events.pop(); // 最后一段可能不完整，留到下一轮

      for (const line of events) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          const json = JSON.parse(data);
          const delta = extract(json);
          if (delta) {
            full += delta;
            opts.onDelta && opts.onDelta(delta, full);
          }
        } catch (e) { /* 忽略无法解析的行 */ }
      }
    }
    return full;
  }

  // ---------- 对外接口 ----------
  return {
    /**
     * 发起一次对话请求（流式）
     * @param {Object} cfg  apiConfig: { type, baseURL, apiKey, model }
     * @param {Array} messages [{role, content}]
     * @param {Object} opts  { onDelta(deltaText, fullText), signal, onRetryStatus(status, attempt, waitMs) }
     * @returns {Promise<string>} 完整回复文本
     * 限流(429)/临时故障(5xx) 自动重试最多3次；打断时立刻中止等待
     */
    async chat(cfg, messages, opts = {}) {
      if (!cfg) throw new Error('未选择 API 配置');
      if (!cfg.apiKey) throw new Error(`「${cfg.name || '未命名'}」的 API Key 为空，请在设置中填写`);
      switch (cfg.type) {
        case 'claude': return chatClaude(cfg, messages, opts);
        case 'custom': return chatCustom(cfg, messages, opts);
        case 'openai':
        default:       return chatOpenAI(cfg, messages, opts);
      }
    }
  };
})();
