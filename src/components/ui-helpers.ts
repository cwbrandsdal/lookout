export const TAB_MIME = 'application/x-lookout-tab';

const clocks = new Set<(now: number) => void>();
let timer: number;

/** One timer per window, only while at least one command duration is visible. */
export function subscribeSeconds(listener: (now: number) => void): () => void {
  if (!clocks.size) {
    timer = window.setInterval(() => {
      const now = Date.now();
      for (const tick of clocks) {
        tick(now);
      }
    }, 1000);
  }
  clocks.add(listener);
  return () => {
    if (clocks.delete(listener) && !clocks.size) {
      window.clearInterval(timer);
    }
  };
}

/** Apply at most one resize per frame, including the final move on release. */
export function trackResize(target: HTMLElement, pointerId: number, resize: (event: PointerEvent) => void, done?: () => void) {
  target.setPointerCapture(pointerId);
  let frame: number | null = null;
  let latest: PointerEvent;
  const flush = () => {
    frame = null;
    resize(latest);
  };
  const move = (event: PointerEvent) => {
    if (event.pointerId === pointerId) {
      latest = event;
      if (frame === null) {
        frame = requestAnimationFrame(flush);
      }
    }
  };
  const finish = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) {
      return;
    }
    target.removeEventListener('pointermove', move);
    target.removeEventListener('pointerup', finish);
    target.removeEventListener('pointercancel', finish);
    target.removeEventListener('lostpointercapture', finish);
    if (frame !== null) {
      cancelAnimationFrame(frame);
      flush();
    }
    done?.();
  };
  target.addEventListener('pointermove', move);
  target.addEventListener('pointerup', finish);
  target.addEventListener('pointercancel', finish);
  target.addEventListener('lostpointercapture', finish);
}

export function profileGlyph(kind?: string): string {
  switch (kind) {
    case 'pwsh':
    case 'powershell':
      return '❯';
    case 'cmd':
      return '>';
    case 'bash':
      return '$';
    case 'wsl':
      return '🐧';
    case 'ssh':
      return '⇄';
    default:
      return '›';
  }
}
