import type { HostToRenderer } from '../../../src/shared/host-protocol';
import type { PtyLike } from '../../../src/shared/pty';
import type { WindowPort } from '../host-core';

export class FakePty implements PtyLike {
  private static nextPid = 4000;
  readonly pid = FakePty.nextPid++;
  readonly writes: string[] = [];
  readonly resizes: Array<[number, number]> = [];
  pauses = 0;
  resumes = 0;
  kills = 0;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: { exitCode: number }) => void>();

  onData(listener: (data: string) => void): { dispose(): void } {
    this.dataListeners.add(listener);
    return { dispose: () => { this.dataListeners.delete(listener); } };
  }

  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void } {
    this.exitListeners.add(listener);
    return { dispose: () => { this.exitListeners.delete(listener); } };
  }

  write(data: string): void { this.writes.push(data); }
  resize(cols: number, rows: number): void { this.resizes.push([cols, rows]); }
  kill(): void { this.kills += 1; }
  pause(): void { this.pauses += 1; }
  resume(): void { this.resumes += 1; }

  emitData(data: string): void { for (const listener of this.dataListeners) listener(data); }
  emitExit(exitCode: number): void { for (const listener of this.exitListeners) listener({ exitCode }); }
}

export class FakePort implements WindowPort {
  readonly messages: HostToRenderer[] = [];
  closed = false;
  private messageListener: ((message: unknown) => void) | null = null;
  private closeListener: (() => void) | null = null;

  post(message: HostToRenderer): void {
    if (!this.closed) this.messages.push(message);
  }
  onMessage(callback: (message: unknown) => void): void { this.messageListener = callback; }
  onClose(callback: () => void): void { this.closeListener = callback; }
  close(): void { this.closed = true; }

  send(message: unknown): void { this.messageListener?.(message); }
  remoteClose(): void { this.closed = true; this.closeListener?.(); }
  data(sessionId?: string): string {
    return this.messages
      .filter((message): message is Extract<HostToRenderer, { type: 'data' }> => message.type === 'data' && (!sessionId || message.sessionId === sessionId))
      .map((message) => message.data)
      .join('');
  }
  ofType<T extends HostToRenderer['type']>(type: T): Array<Extract<HostToRenderer, { type: T }>> {
    return this.messages.filter((message): message is Extract<HostToRenderer, { type: T }> => message.type === type);
  }
}

export async function until<T>(read: () => T | undefined | null | false, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
