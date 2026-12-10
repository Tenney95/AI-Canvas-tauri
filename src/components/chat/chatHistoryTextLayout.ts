/** Estimates the intrinsic block size of completed, plain chat replies. */
type Pretext = typeof import('@chenglou/pretext');
type LayoutWindow = Window & typeof globalThis;

type LayoutCommit = {
  write: () => void;
  reflowsText?: boolean;
};

type LayoutRequest = {
  afterResize: boolean;
  measure: () => LayoutCommit | undefined;
};

type LayoutEntry = {
  resized: (rect: DOMRectReadOnly) => LayoutRequest | undefined;
  reset: () => void;
};

const RESIZE_SETTLE_MS = 120;

let pretext: Promise<Pretext> | undefined;
const observers = new WeakMap<Document, ReturnType<typeof createLayoutObserver>>();

function rememberScrollAnchor(scroller: HTMLElement) {
  const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  if (distanceFromBottom < 80) {
    return () => {
      const top = scroller.scrollHeight - scroller.clientHeight - Math.max(0, distanceFromBottom);
      if (Math.abs(top - scroller.scrollTop) > 0.5) scroller.scrollTo({ top, behavior: 'instant' });
    };
  }

  // Message rows are in vertical order. Read only logarithmically many outer
  // boxes so an anchor does not force layout of the skipped text.
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  let first = 0;
  let end = scroller.children.length;
  while (first < end) {
    const middle = Math.floor((first + end) / 2);
    if (scroller.children[middle].getBoundingClientRect().bottom <= top) first = middle + 1;
    else end = middle;
  }
  const anchor = scroller.children[first];
  if (!anchor) return undefined;
  const before = anchor.getBoundingClientRect().top;
  return () => {
    if (!anchor.isConnected) return;
    const delta = anchor.getBoundingClientRect().top - before;
    if (Math.abs(delta) > 0.5) scroller.scrollTo({ top: scroller.scrollTop + delta, behavior: 'instant' });
  };
}

function createLayoutObserver(view: LayoutWindow, doc: Document, engine: Pretext) {
  const entries = new Map<Element, LayoutEntry>();
  const pending = new Map<Element, LayoutCommit>();
  const deferred = new Map<Element, LayoutRequest>();
  let frame: number | undefined;
  let settleTimer: number | undefined;
  const measure = (target: Element, request: LayoutRequest) => {
    const commit = request.measure();
    if (commit) pending.set(target, commit);
  };
  const scheduleWrites = () => {
    // Containment changes observed sizes. Apply writes outside the observer
    // delivery to avoid ResizeObserver loop errors during a panel resize.
    if (!pending.size || frame !== undefined) return;
    frame = view.requestAnimationFrame(() => {
      frame = undefined;
      const commits = [...pending];
      pending.clear();
      const scrollers = new Set<HTMLElement>();
      for (const [element, commit] of commits) {
        if (!commit.reflowsText) continue;
        const scroller = element.closest?.<HTMLElement>('.chat-panel-messages');
        if (scroller) scrollers.add(scroller);
      }
      const restoreAnchors = [...scrollers].map(rememberScrollAnchor);
      for (const [, commit] of commits) commit.write();
      for (const restore of restoreAnchors) restore?.();
    });
  };
  const resize = new view.ResizeObserver((changes) => {
    let changedWidth = false;
    for (const { target, contentRect } of changes) {
      const request = entries.get(target)?.resized(contentRect);
      if (!request) continue;
      if (request.afterResize) {
        deferred.set(target, request);
        changedWidth = true;
      } else {
        measure(target, request);
      }
    }
    if (changedWidth) {
      view.clearTimeout(settleTimer);
      // Visible text already reflows natively. Keep the offscreen estimates and
      // scroll correction out of the hot path of a continuous width drag.
      settleTimer = view.setTimeout(() => {
        for (const [target, request] of deferred) measure(target, request);
        deferred.clear();
        scheduleWrites();
      }, RESIZE_SETTLE_MS);
    }
    scheduleWrites();
  });
  const invalidate = () => {
    pending.clear();
    deferred.clear();
    view.clearTimeout(settleTimer);
    engine.clearCache();
    for (const [element, entry] of entries) {
      entry.reset();
      resize.unobserve(element);
      resize.observe(element);
    }
  };
  const locale = typeof view.MutationObserver === 'function' ? new view.MutationObserver(invalidate) : undefined;
  locale?.observe(doc.documentElement, { attributeFilter: ['lang'] });
  doc.fonts?.addEventListener('loadingdone', invalidate);

  return {
    observe(element: Element, entry: LayoutEntry) {
      entries.set(element, entry);
      resize.observe(element);
      return () => {
        entries.delete(element);
        pending.delete(element);
        deferred.delete(element);
        resize.unobserve(element);
        if (entries.size) return;
        if (frame !== undefined) view.cancelAnimationFrame(frame);
        view.clearTimeout(settleTimer);
        resize.disconnect();
        locale?.disconnect();
        doc.fonts?.removeEventListener('loadingdone', invalidate);
        observers.delete(doc);
      };
    },
  };
}

function prepareText(view: LayoutWindow, engine: Pretext, element: HTMLDivElement, paragraphs: readonly (readonly string[])[]) {
  const style = view.getComputedStyle(element);
  const font = [style.fontStyle, style.fontWeight, style.fontSize, style.fontFamily].join(' ');
  const lineHeight = Number.parseFloat(style.lineHeight);
  const letterSpacing = style.letterSpacing === 'normal' ? 0 : Number.parseFloat(style.letterSpacing);
  const firstParagraph = element.firstElementChild;
  const paragraphGap = paragraphs.length > 1 && firstParagraph
    ? Number.parseFloat(view.getComputedStyle(firstParagraph).marginBlockEnd)
    : 0;
  if (!style.fontFamily || !Number.isFinite(lineHeight) || lineHeight <= 0
    || !Number.isFinite(letterSpacing) || !Number.isFinite(paragraphGap)) return undefined;

  // Each line is a text span followed by an explicit <br>. Its internal whitespace
  // uses the browser's normal collapsing rules, not the user bubble's pre-wrap.
  const lines = paragraphs.flatMap((paragraph) =>
    paragraph.map((line) => engine.prepare(line, font, { whiteSpace: 'normal', letterSpacing })),
  );
  const verticalMargins = paragraphGap * (paragraphs.length - 1);
  return (width: number) => lines.reduce((height, line) =>
    height + engine.layout(line, width, lineHeight).height, verticalMargins);
}

export function observeChatHistoryTextLayout(element: HTMLDivElement, paragraphs: readonly (readonly string[])[]): () => void {
  const doc = element.ownerDocument;
  const view = doc.defaultView as LayoutWindow | null;
  // CSS feature detection alone also admits WebKit versions whose skipped text
  // is missing from Find. Keep native rendering there until that path is verified.
  if (!view || !/Chrome\/\d+/.test(view.navigator.userAgent)
    || typeof view.ResizeObserver !== 'function'
    || !view.CSS?.supports('content-visibility', 'auto')
    || !view.CSS.supports('contain-intrinsic-block-size', 'auto 1px')) return () => {};

  let stopped = false;
  let unobserve: (() => void) | undefined;
  let sizeForWidth: ReturnType<typeof prepareText>;
  let widthSeen = 0;
  let calibrated = false;
  let incompatible = false;
  const showNativeLayout = () => {
    calibrated = false;
    element.style.contentVisibility = '';
    element.style.containIntrinsicBlockSize = '';
  };
  const reset = () => {
    widthSeen = 0;
    sizeForWidth = undefined;
    incompatible = false;
    showNativeLayout();
  };

  pretext ??= import('@chenglou/pretext');
  void pretext.then((engine) => {
    if (stopped || !element.isConnected) return;
    let observer = observers.get(doc);
    if (!observer) {
      observer = createLayoutObserver(view, doc, engine);
      observers.set(doc, observer);
    }
    unobserve = observer.observe(element, {
      reset,
      resized({ width, height }) {
        if (incompatible || width <= 0 || height <= 0 || width === widthSeen || doc.fonts?.status === 'loading') return;
        widthSeen = width;
        const fallback = () => {
          incompatible = true;
          return { write: showNativeLayout, reflowsText: calibrated };
        };
        return {
          afterResize: calibrated,
          measure() {
            try {
              sizeForWidth ??= prepareText(view, engine, element, paragraphs);
              const estimate = sizeForWidth?.(width);
              if (estimate === undefined || !Number.isFinite(estimate) || estimate <= 0
                || (!calibrated && Math.abs(estimate - height) > 1)) return fallback();
              // Keep the initial extent exact so async preparation cannot move
              // the older-message anchor. Later widths reuse the prepared text.
              const intrinsicHeight = calibrated ? estimate : height;
              const intrinsicSize = 'auto ' + intrinsicHeight + 'px';
              if (calibrated && element.style.containIntrinsicBlockSize === intrinsicSize) return;
              return {
                reflowsText: calibrated,
                write() {
                  calibrated = true;
                  element.style.containIntrinsicBlockSize = intrinsicSize;
                  element.style.contentVisibility = 'auto';
                },
              };
            } catch {
              return fallback();
            }
          },
        };
      },
    });
  }).catch(() => {
    // A missing chunk or Canvas text metrics should leave the real DOM visible.
  });

  return () => {
    stopped = true;
    unobserve?.();
    if (calibrated) reset();
  };
}
