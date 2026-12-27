import { isTauriEnv } from '../../services/fs/core';

/** One-way presentation settings for the sandbox. Never read the child document. */
export function bindWebPreviewScrollbars(frame: HTMLIFrameElement | null) {
  if (!frame || !isTauriEnv()) return;
  const root = document.documentElement;
  const viewport = frame.closest('.react-flow__viewport');
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let previousScale = 0;
  let raf = 0;

  function publish(force: boolean) {
    if (!frame?.contentWindow || !frame.offsetWidth) return;
    const scale = frame.getBoundingClientRect().width / frame.offsetWidth;
    if (!(scale > 0) || (!force && previousScale === scale)) return;
    previousScale = scale;
    const style = getComputedStyle(frame);
    const token = (name: string) => style.getPropertyValue(name).trim();
    // sandbox="allow-scripts" has an opaque origin. Only these public UI values cross the boundary.
    frame.contentWindow.postMessage({
      type: 'ai-canvas:preview-scrollbars',
      scale,
      thumb: token('--scrollbar-thumb'),
      hover: token('--scrollbar-thumb-hover'),
      active: token('--scrollbar-thumb-active'),
      fast: token('--dur-fast'),
      base: token('--transition-base'),
      smooth: token('--transition-smooth'),
      reduced: motion.matches || root.dataset.appearanceMotion === 'reduced',
    }, '*');
  }

  const refresh = () => publish(true);
  const observer = new MutationObserver((records) => {
    if (records.some(record => record.target === root)) previousScale = 0;
    if (!raf) raf = requestAnimationFrame(() => {
      raf = 0;
      publish(false);
    });
  });
  observer.observe(root, {
    attributes: true,
    attributeFilter: ['style', 'class', 'data-theme', 'data-performance-mode', 'data-appearance-motion'],
  });
  if (viewport) observer.observe(viewport, { attributes: true, attributeFilter: ['style'] });
  // A navigation within an existing node gets a fresh document, even at the same zoom.
  frame.addEventListener('load', refresh);
  motion.addEventListener('change', refresh);
  refresh();
  return () => {
    frame.removeEventListener('load', refresh);
    motion.removeEventListener('change', refresh);
    observer.disconnect();
    cancelAnimationFrame(raf);
  };
}
