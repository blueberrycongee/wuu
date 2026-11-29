import type { ApplicationPreviewContentV1, PreviewFileTargetV1 } from "../../../packages/plugin-sdk/src/ui-preview-content";

/** Install observation before the initial read. A burst during a slow read needs
 * just one subsequent read, and a retired view must never receive a late result. */
export function observePreviewReads<T>(
  service: ApplicationPreviewContentV1 | undefined,
  target: PreviewFileTargetV1 | undefined,
  read: (signal: AbortSignal) => Promise<T>,
  receive: (value: T) => void,
  failed: (error: unknown) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let release: (() => void) | undefined;
  let pending = false;
  let reading = false;
  let watching = false;
  async function refresh() {
    if (signal.aborted) return;
    pending = true;
    if (reading) return;
    reading = true;
    do {
      pending = false;
      try {
        const value = await read(signal);
        if (!signal.aborted) receive(value);
      } catch (error) {
        if (!signal.aborted && !pending) failed(error);
      }
    } while (pending && !signal.aborted);
    reading = false;
  }

  async function start() {
    if (target && service?.capabilities.watch && service.watch) {
      watching = true;
      try {
        release = await service.watch(target, change => {
          if (change.type === "error") watching = false;
          void refresh();
        }, { signal });
        if (signal.aborted) { release(); return; }
      } catch {
        // An absent file or unavailable watch can still be read on reactivation.
        watching = false;
      }
    }
    await refresh();
  }
  void start();
  return {
    refreshIfUnobserved() { if (!watching) void refresh(); },
    stop() { controller.abort(); release?.(); },
  };
}
