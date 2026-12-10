import { useCallback, useContext, useEffect, useState } from 'react';
import { CanvasNodeLodContext } from './useCanvasNodeLod';

/** Delay a newly mounted body during a canvas gesture without hiding an existing one. */
export function useDeferredCanvasNodeBody(nodeId: string, showImmediately: boolean) {
  const runtime = useContext(CanvasNodeLodContext);
  const [deferredRuntime, setDeferredRuntime] = useState(() =>
    !showImmediately && runtime?.isInteracting() ? runtime : null,
  );
  const pending = deferredRuntime !== null && deferredRuntime === runtime && !showImmediately;

  // Once the body is available, selection and gesture changes must not hide it.
  if (!pending && deferredRuntime !== null) setDeferredRuntime(null);

  const reveal = useCallback(() => setDeferredRuntime(null), []);
  useEffect(() => {
    if (pending) return deferredRuntime.enqueueDisplay({}, reveal, nodeId);
  }, [deferredRuntime, nodeId, pending, reveal]);

  return { pending, reveal };
}
