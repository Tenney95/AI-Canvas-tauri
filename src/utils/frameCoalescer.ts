/** frameCoalescer — 每帧只处理最近一次预览输入，结束手势时可丢弃待执行输入。 */
const NO_PENDING_INPUT = Symbol('no pending frame input');

export function createFrameCoalescer<T>(run: (value: T) => void) {
  let frame: number | undefined;
  let pending: T | typeof NO_PENDING_INPUT = NO_PENDING_INPUT;

  function flush() {
    frame = undefined;
    const latest = pending;
    pending = NO_PENDING_INPUT;
    if (latest !== NO_PENDING_INPUT) run(latest);
  }

  return {
    schedule(value: T) {
      pending = value;
      if (frame === undefined) frame = requestAnimationFrame(flush);
    },
    cancel() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      pending = NO_PENDING_INPUT;
    },
  };
}
