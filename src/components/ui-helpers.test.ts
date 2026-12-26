import { afterEach, describe, expect, it, vi } from 'vitest';

import { subscribeSeconds, trackResize } from './ui-helpers';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('shares one clock between visible duration labels and stops when the last one leaves', () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', globalThis);
  const first = vi.fn();
  const second = vi.fn();
  const stopFirst = subscribeSeconds(first);
  const stopSecond = subscribeSeconds(second);
  try {
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(first).toHaveBeenCalledWith(Date.now());
    expect(second).toHaveBeenCalledWith(Date.now());
    stopFirst();
    vi.advanceTimersByTime(1000);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  } finally {
    stopFirst();
    stopSecond();
  }
  expect(vi.getTimerCount()).toBe(0);
});

describe('pointer resize', () => {
  it.each(['pointerup', 'pointercancel', 'lostpointercapture'])('coalesces moves, flushes and removes listeners on %s', (end) => {
    const target = Object.assign(new EventTarget(), { setPointerCapture: vi.fn() });
    const send = (type: string, clientX: number, pointerId = 5) => target.dispatchEvent(Object.assign(new Event(type), { pointerId, clientX }));
    let frame: FrameRequestCallback;
    const request = vi.fn((cb: FrameRequestCallback) => {
      frame = cb;
      return 0;
    });
    const cancel = vi.fn();
    vi.stubGlobal('requestAnimationFrame', request);
    vi.stubGlobal('cancelAnimationFrame', cancel);
    const widths: number[] = [];
    const done = vi.fn();
    trackResize(target as unknown as HTMLElement, 5, (event) => widths.push(event.clientX), done);
    expect(target.setPointerCapture).toHaveBeenCalledWith(5);
    send('pointermove', 100);
    send('pointermove', 120);
    send('pointermove', 150, 7);
    send(end, 150, 7);
    expect(request).toHaveBeenCalledTimes(1);
    expect(widths).toEqual([]);
    frame!(1);
    expect(widths).toEqual([120]);
    send('pointermove', 240);
    send(end, 240);
    send('pointermove', 300);
    send('pointerup', 300);
    expect(widths).toEqual([120, 240]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledWith(0);
    expect(done).toHaveBeenCalledTimes(1);
  });
});
