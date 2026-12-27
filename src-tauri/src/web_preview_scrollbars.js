// Tauri runs this fixed function in each new document. Only a direct preview
// frame receiving settings from the main window may create an overlay.
function installPreviewScrollbars(uiKit) {
  if (window === top || parent !== top) return;
  const offline = location.protocol === 'canvas-preview:'
    || (location.protocol === 'http:' && location.hostname === 'canvas-preview.localhost');
  if (!offline && location.protocol !== 'https:') return;

  let update;
  window.addEventListener('message', (event) => {
    if (!event.isTrusted || event.source !== parent || event.data?.type !== 'ai-canvas:preview-scrollbars') return;
    const { scale } = event.data;
    if (!Number.isFinite(scale) || scale <= 0 || !document.documentElement) return;
    event.stopImmediatePropagation();
    update ??= mount();
    update(event.data);
  }, true);

  function mount() {
    const host = document.createElement('div');
    host.id = 'ai-canvas-scrollbars';
    host.setAttribute('aria-hidden', 'true');
    const shadow = host.attachShadow({ mode: 'open' });
    const layer = document.createElement('div');
    layer.className = 'ui-scrollbar';
    shadow.append(layer);

    // The sheet belongs to this document only. If the host is removed, the
    // native controls immediately work again, even on a page that replaces body.
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(uiKit);
    shadow.adoptedStyleSheets = [sheet];
    const page = new CSSStyleSheet();
    page.replaceSync(`
      :root > #ai-canvas-scrollbars {
        all: initial;
        position: fixed;
        inset: 0;
        z-index: 2147483647;
        pointer-events: none;
      }
      :root:has(> #ai-canvas-scrollbars),
      :root:has(> #ai-canvas-scrollbars) * {
        scrollbar-width: none;
        scrollbar-gutter: auto;
      }
      :root:has(> #ai-canvas-scrollbars)::-webkit-scrollbar,
      :root:has(> #ai-canvas-scrollbars) *::-webkit-scrollbar {
        display: none;
        width: 0;
        height: 0;
      }
    `);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, page];

    let zoom = 1;
    let current;
    let drag;
    let fade;
    let raf;
    const vertical = makeBar('vertical', 'clientY', 'top');
    const horizontal = makeBar('horizontal', 'clientX', 'left');
    const resize = new ResizeObserver(invalidate);
    const root = () => document.scrollingElement || document.documentElement;

    function makeBar(axis, pointer, property) {
      const thumb = document.createElement('div');
      thumb.className = 'ui-scrollbar__thumb ui-scrollbar__thumb--' + axis;
      layer.append(thumb);
      const bar = { thumb, pointer, property };
      thumb.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || drag || !current || !bar.ratio) return;
        event.preventDefault();
        thumb.setPointerCapture(event.pointerId);
        drag = { bar, id: event.pointerId, start: event[pointer], offset: bar.position };
        thumb.classList.add('is-dragging');
        clearTimeout(fade);
      });
      thumb.addEventListener('pointermove', (event) => {
        if (drag?.bar !== bar || event.pointerId !== drag.id) return;
        const offset = drag.offset + (event[pointer] - drag.start) * bar.ratio;
        current.scrollTo({ [property]: offset, behavior: 'instant' });
      });
      thumb.addEventListener('lostpointercapture', () => {
        if (drag?.bar !== bar) return;
        drag = undefined;
        thumb.classList.remove('is-dragging');
        scheduleFade();
      });
      thumb.addEventListener('pointerleave', scheduleFade);
      return bar;
    }

    function scheduleFade() {
      clearTimeout(fade);
      if (drag) return;
      fade = setTimeout(() => {
        if (drag || layer.matches(':hover')) return;
        vertical.thumb.classList.remove('is-visible');
        horizontal.thumb.classList.remove('is-visible');
        resize.disconnect();
        current = undefined;
      }, 750);
    }
    function measure(el) {
      const main = el === root();
      const width = main ? innerWidth : el.clientWidth;
      const height = main ? innerHeight : el.clientHeight;
      const x = el.scrollWidth - width > 4;
      const y = el.scrollHeight - height > 4;
      if ((!x && !y) || !width || !height) return;
      const style = getComputedStyle(el);
      const scrolls = (mode) => /^(auto|scroll|overlay)$/.test(mode) || (main && mode === 'visible');
      const horizontal = x && scrolls(style.overflowX);
      const vertical = y && scrolls(style.overflowY);
      if (!horizontal && !vertical) return;
      const area = { left: 0, top: 0, width, height, horizontal, vertical, rtl: style.direction === 'rtl' };
      if (!main) {
        const rect = el.getBoundingClientRect();
        const sx = rect.width / el.offsetWidth;
        const sy = rect.height / el.offsetHeight;
        area.left = rect.left + el.clientLeft * sx;
        area.top = rect.top + el.clientTop * sy;
        area.width *= sx;
        area.height *= sy;
      }
      return area;
    }

    // Same screen-space geometry as overlayScrollbarGeometry. The frame's
    // viewport is already in local units, so only the UI insets need scaling.
    function draw(bar, box, show) {
      const y = bar === vertical;
      const available = box && (y ? box.vertical : box.horizontal);
      const { thumb } = bar;
      thumb.classList.toggle('is-unavailable', !available);
      if (!available) return;
      const span = y ? box.height : box.width;
      const full = y ? current.scrollHeight : current.scrollWidth;
      const client = current === root() ? span : y ? current.clientHeight : current.clientWidth;
      const range = full - client;
      const gap = box.vertical && box.horizontal ? 8 : 0;
      const track = span - 2 * Math.min(6 / zoom, span / 4) - Math.min(gap / zoom, span / 4);
      const size = Math.max(Math.min(36 / zoom, track / 2), track * client / full);
      const travel = track - size;
      bar.position = y ? current.scrollTop : current.scrollLeft;
      bar.ratio = travel > 0 ? range / travel : 0;
      const position = !y && box.rtl ? bar.position + range : bar.position;
      const offset = Math.min(6 / zoom, span / 4) + travel * Math.min(1, Math.max(0, position / range));
      const xPos = box.left + (y ? box.width - 10 / zoom : offset);
      const yPos = box.top + (y ? offset : box.height - 10 / zoom);
      thumb.style.setProperty('--overlay-scrollbar-x', xPos + 'px');
      thumb.style.setProperty('--overlay-scrollbar-y', yPos + 'px');
      thumb.style.setProperty('--overlay-scrollbar-size', size + 'px');
      thumb.style.setProperty('--overlay-scrollbar-hit-size', 8 / zoom + 'px');
      thumb.classList.toggle('is-visible', show);
    }

    function show(el, box, x, y) {
      if (el !== current) {
        resize.disconnect();
        current = el;
        resize.observe(el);
        if (el === root() && document.body) resize.observe(document.body);
      }
      draw(vertical, box, y);
      draw(horizontal, box, x);
      scheduleFade();
    }

    function invalidate() {
      if (raf || !current) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (!current) return;
        const box = current.isConnected && measure(current);
        for (const bar of [vertical, horizontal]) {
          draw(bar, box, bar.thumb.classList.contains('is-visible'));
        }
      });
    }
    document.addEventListener('scroll', (event) => {
      const el = event.target === document ? root() : event.target;
      if (!(el instanceof HTMLElement) || (drag && el !== current)) return;
      const box = measure(el);
      if (box) show(el, box, true, true);
    }, { capture: true, passive: true });
    window.addEventListener('resize', invalidate);

    // Inspect just the pointed branch, never walk a whole page or its text.
    let move;
    let hit;
    document.addEventListener('pointermove', (event) => {
      if (drag || event.target === host || event.pointerType === 'touch') return;
      hit = { x: event.clientX, y: event.clientY, el: event.target };
      if (move) return;
      move = requestAnimationFrame(() => {
        move = 0;
        if (drag) return;
        const { x, y } = hit;
        for (let el = hit.el; el; el = el.parentElement) {
          if (!(el instanceof HTMLElement)) continue;
          const box = measure(el);
          if (!box) continue;
          const dx = box.left + box.width - x;
          const dy = box.top + box.height - y;
          if (dx < 0 || dy < 0 || x < box.left || y < box.top) continue;
          const v = box.vertical && dx <= Math.min(14 / zoom, box.width / 3);
          const h = box.horizontal && dy <= Math.min(14 / zoom, box.height / 3);
          if (v || h) return show(el, box, h, v);
        }
      });
    }, { capture: true, passive: true });

    document.documentElement.append(host);
    return (config) => {
      zoom = config.scale;
      layer.style.setProperty('--scrollbar-thumb', config.thumb);
      layer.style.setProperty('--scrollbar-thumb-hover', config.hover);
      layer.style.setProperty('--scrollbar-thumb-active', config.active);
      layer.style.setProperty('--dur-fast', config.reduced ? '0s' : config.fast);
      layer.style.setProperty('--transition-base', config.reduced ? '0s' : config.base);
      layer.style.setProperty('--transition-smooth', config.reduced ? '0s' : config.smooth);
      invalidate();
    };
  }
}
