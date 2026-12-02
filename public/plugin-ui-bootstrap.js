/**
 * plugin-ui-bootstrap — 为隔离插件页面提供有界的宿主通信协议。
 */
(() => {
  'use strict';

  const CHANNEL = 'ai-canvas-plugin-ui-v1';
  const REQUEST_TIMEOUT_MS = 30_000;
  const LONG_REQUEST_TIMEOUT_MS = 180_000;
  const params = new URLSearchParams(
    window.location.protocol === 'blob:'
      ? window.location.hash.slice(1)
      : window.location.search,
  );
  const sessionId = params.get('session');
  const exportName = params.get('export');
  const bundleUrl = params.get('bundle');
  const root = document.getElementById('root');
  const pending = new Map();
  const bundleExports = Object.create(null);
  let context = null;
  let latestTheme = null;
  let latestLocale = null;
  let busy = false;
  let cleanup = null;

  const hostGlobal = Object.freeze({ exports: bundleExports });
  Object.defineProperty(window, '__AI_CANVAS_PLUGIN_HOST__', {
    value: hostGlobal,
    writable: false,
    configurable: false,
  });

  function showStatus(message, isError = false) {
    root.replaceChildren();
    const panel = document.createElement('div');
    panel.className = isError
      ? 'plugin-ui-status plugin-ui-status-error'
      : 'plugin-ui-status';
    panel.textContent = message;
    root.appendChild(panel);
  }

  function requestTimeoutMs(kind, payload) {
    if (kind !== 'effect' && kind !== 'submit') return REQUEST_TIMEOUT_MS;
    const defaults = context?.host?.uiSliceWait;
    const effectType = payload?.type;
    const model = kind === 'effect' && effectType === 'model.generate';
    const sliceOperation = kind === 'submit' || (kind === 'effect'
      && (effectType === 'image.uiSlice.inspect' || effectType === 'image.uiSlice.ocr'
        || effectType === 'image.uiSlice.openDraft' || effectType === 'image.uiSlice.publish'));
    if (!defaults || (!model && !sliceOperation)) return LONG_REQUEST_TIMEOUT_MS;
    const waits = (kind === 'submit' ? payload?.data?.uiSliceWait : payload?.uiSliceWait) ?? defaults;
    const { hostSeconds, modelSeconds, replySeconds } = waits;
    const validSeconds = (seconds) => Number.isInteger(seconds) && seconds >= 0 && seconds <= defaults.maxSeconds;
    if (![hostSeconds, modelSeconds, replySeconds].every(validSeconds)) return LONG_REQUEST_TIMEOUT_MS;
    if (model) return modelSeconds && replySeconds ? (modelSeconds + replySeconds) * 1_000 : 0;
    // 给 Broker 先报告普通操作已结束的时间，避免两个同长定时器争抢回包。
    return hostSeconds ? (hostSeconds + 2) * 1_000 : 0;
  }

  function request(kind, payload = null) {
    if (!sessionId) return Promise.reject(new Error('缺少插件界面会话'));
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timeoutMs = requestTimeoutMs(kind, payload);
      const timeoutId = timeoutMs === 0 ? undefined : window.setTimeout(() => {
        if (!pending.delete(requestId)) return;
        reject(new Error('宿主请求超时'));
      }, timeoutMs);
      pending.set(requestId, { resolve, reject, timeoutId });
      window.parent.postMessage({
        channel: CHANNEL,
        direction: 'request',
        sessionId,
        requestId,
        kind,
        payload,
      }, '*');
    });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const response = event.data;
    if (!response || response.channel !== CHANNEL || response.sessionId !== sessionId) return;
    if (response.direction === 'event' && response.kind === 'locale') {
      if (!['zh-CN', 'en-US', 'ja-JP', 'ko-KR'].includes(response.value)) return;
      latestLocale = response.value;
      if (!context || context.locale === response.value) return;
      context = { ...context, locale: response.value };
      document.documentElement.setAttribute('lang', response.value);
      window.dispatchEvent(new CustomEvent('ai-canvas-locale-change', { detail: response.value }));
      return;
    }
    if (response.direction === 'event' && response.kind === 'theme') {
      if (response.value !== 'dark' && response.value !== 'light') return;
      latestTheme = response.value;
      if (!context || context.theme === response.value) return;
      context = { ...context, theme: response.value };
      document.documentElement.setAttribute('data-theme', response.value);
      window.dispatchEvent(new CustomEvent('ai-canvas-theme-change', { detail: response.value }));
      return;
    }
    if (response.direction !== 'response') return;
    const entry = pending.get(response.requestId);
    if (!entry) return;
    pending.delete(response.requestId);
    window.clearTimeout(entry.timeoutId);
    if (response.ok) entry.resolve(response.value);
    else entry.reject(new Error(response.error || '宿主拒绝了请求'));
  });

  function loadBundle(url) {
    const parsed = new URL(url);
    const isWindowsProtocol = parsed.origin === 'http://plugin-ui.localhost';
    const isCustomProtocol = parsed.protocol === 'plugin-ui:' && parsed.hostname === 'localhost';
    if (!isWindowsProtocol && !isCustomProtocol) {
      throw new Error('插件界面产物地址无效');
    }
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = parsed.href;
      script.onload = resolve;
      script.onerror = () => reject(new Error('插件界面产物加载失败'));
      document.head.appendChild(script);
    });
  }

  async function withBusy(operation) {
    if (busy) throw new Error('插件界面正在执行操作');
    busy = true;
    try {
      return await operation();
    } finally {
      busy = false;
    }
  }

  function createProps() {
    const props = {
      surface: context.surface,
      host: context.host,
      get theme() {
        return context.theme;
      },
      get locale() {
        return context.locale;
      },
      node: context.node,
      models: context.models,
      resources: context.resources,
      get parameters() {
        return context.parameters;
      },
      get busy() {
        return busy;
      },
      runEffect(effect) {
        return withBusy(() => request('effect', effect));
      },
      async setParameters(patch) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          throw new Error('参数更新必须是对象');
        }
        await request('set-parameters', patch);
        context = { ...context, parameters: { ...context.parameters, ...patch } };
      },
      submit(data = {}) {
        const submitted = { ...context.parameters, ...data };
        return withBusy(() => request('submit', { data: submitted }));
      },
      close() {
        return request('close');
      },
      toast(message, type = 'success') {
        return request('toast', { message, type });
      },
    };
    return Object.freeze(props);
  }

  async function boot() {
    if (!root || !sessionId || !exportName || !bundleUrl) {
      throw new Error('插件界面参数缺失');
    }
    let parentDocumentAccessible = true;
    try {
      void window.parent.document;
    } catch {
      parentDocumentAccessible = false;
    }
    if (
      window.parent === window
      || window.location.protocol !== 'blob:'
      || window.origin !== 'null'
      || parentDocumentAccessible
    ) {
      throw new Error('插件界面隔离边界无效');
    }
    showStatus('正在加载插件界面…');
    context = await request('context');
    context = { ...context, theme: latestTheme ?? context.theme, locale: latestLocale ?? context.locale ?? 'zh-CN' };
    document.documentElement.setAttribute('lang', context.locale);
    document.documentElement.setAttribute('data-theme', context.theme);
    await loadBundle(bundleUrl);
    const mount = bundleExports[exportName];
    if (typeof mount !== 'function') {
      throw new Error(`插件未导出挂载函数: ${exportName}`);
    }
    root.replaceChildren();
    const result = await mount(root, createProps());
    if (typeof result === 'function') cleanup = result;
  }

  window.addEventListener('pagehide', () => {
    if (cleanup) cleanup();
    for (const entry of pending.values()) {
      window.clearTimeout(entry.timeoutId);
      entry.reject(new Error('插件界面已关闭'));
    }
    pending.clear();
  }, { once: true });

  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || busy) return;
    event.preventDefault();
    void request('close').catch((error) => {
      showStatus(error instanceof Error ? error.message : String(error), true);
    });
  });

  void boot().catch((error) => {
    showStatus(`插件界面加载失败：${error instanceof Error ? error.message : String(error)}`, true);
  });
})();
