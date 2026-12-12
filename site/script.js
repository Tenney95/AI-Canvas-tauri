/* AI Canvas 官网导航和下载。试用的状态由 demo/demo.js 独立管理。 */
(() => {
  'use strict';

  const year = document.getElementById('year');
  if (year) year.textContent = String(new Date().getFullYear());

  const menu = document.getElementById('menu');
  const toggle = document.getElementById('navToggle');
  if (menu && toggle) {
    /** @param {boolean} open */
    const setOpen = (open) => {
      menu.hidden = !open;
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? '关闭菜单' : '打开菜单');
    };
    toggle.addEventListener('click', () => setOpen(menu.hasAttribute('hidden')));
    document.addEventListener('click', ({ target }) => {
      if (target instanceof Node && !toggle.contains(target)) setOpen(false);
    });
    document.addEventListener('focusin', ({ target }) => {
      if (target instanceof Node && !toggle.contains(target) && !menu.contains(target)) setOpen(false);
    });
    document.addEventListener('keydown', ({ key }) => {
      if (key === 'Escape' && !menu.hidden) {
        setOpen(false);
        toggle.focus();
      }
    });
  }

  function platform() {
    const ua = navigator.userAgent;
    const system = navigator.platform || '';
    if (/Android|iPhone|iPad|iPod/i.test(ua) || (/Mac/i.test(system) && navigator.maxTouchPoints > 1)) {
      return 'mobile';
    }
    if (/Windows|Win64|Win32/i.test(ua) || /Win/i.test(system)) return 'win';
    if (/Mac/i.test(ua) || /Mac/i.test(system)) {
      try {
        const gl = document.createElement('canvas').getContext('webgl');
        const info = gl?.getExtension('WEBGL_debug_renderer_info');
        if (info && /Intel/i.test(gl?.getParameter(info.UNMASKED_RENDERER_WEBGL))) return 'mac-intel';
      } catch {
        // 无法判断芯片时仍进入正式版列表。
      }
      return 'mac';
    }
    if (/Linux|X11|Ubuntu/i.test(ua)) return 'linux';
    return 'unknown';
  }

  const labels = {
    win: '下载 Windows 版',
    mac: '查看 macOS 下载',
    'mac-intel': '查看 Intel Mac 历史版本',
    linux: '查看 Linux 历史版本',
    mobile: '查看桌面版下载',
    unknown: '下载 AI Canvas'
  };
  const os = platform();
  const label = document.getElementById('heroDownloadLabel');
  const download = document.getElementById('heroDownload');
  const link = document.querySelector('[data-os="' + os + '"]');
  if (label) label.textContent = labels[os];
  if (download instanceof HTMLAnchorElement) {
    if (link instanceof HTMLAnchorElement) download.href = link.href;
    if (os === 'mobile') {
      download.href = '#download';
      download.removeAttribute('target');
    }
  }

  fetch('https://api.github.com/repos/Tenney95/AI-Canvas-tauri/releases/latest')
    .then((response) => response.ok ? response.json() : null)
    .then((data) => {
      const tag = data && !data.draft && !data.prerelease && data.tag_name;
      if (typeof tag !== 'string' || !/^v?\d+\.\d+\.\d+$/.test(tag)) return;
      document.querySelectorAll('[data-version]').forEach((el) => {
        el.textContent = tag.startsWith('v') ? tag : 'v' + tag;
      });
    })
    .catch(() => { /* 离线或 API 限流时，HTML 中保留正式版入口。 */ });
})();
