import type { RuntimeEvent } from '@workbench/runtime-adapter';

const reportLimit = 64 * 1024;
const windowSize = 1024;

// Check periodic suffixes at fixed intervals, independent of transport chunk boundaries.
function repeating(text: string, min = windowSize) {
  if (text.length < min) return false;
  for (let period = 1; period <= Math.min(128, text.length / 8); period++) {
    if (text[0] !== text[period]) continue;
    if (text.slice(period) === text.slice(0, -period)) return true;
  }
  return false;
}

class ReportMonitor {
  private buffer = '';
  private bytes = 0;
  private spaces = 0;

  private progress = 0;
  private started = false;
  check(delta: string, now: number) {
    this.bytes += Buffer.byteLength(delta);
    if (this.bytes > reportLimit) return '结构化报告超过 64 KiB';
    for (const c of delta) {
      if (/\s/.test(c)) {
        if (++this.spaces >= windowSize) return '连续空白输出';
      } else {
        this.spaces = 0;
        this.progress = now;
        if (!this.started && c === '{') this.started = true;
      }
      this.buffer += c;
      if (this.buffer.length >= windowSize) {
        if (repeating(this.buffer) || repeating(this.buffer.replace(/\s+/g, ' '), 256))
          return '连续重复输出';
        this.buffer = this.buffer.slice(256);
      }
    }
  }
  stalled(now: number) {
    return this.started && now - this.progress >= 120000;
  }
}

export class TurnStream {
  private monitor = new ReportMonitor();
  private item?: unknown;
  private pending?: RuntimeEvent;
  private chunks: string[] = [];
  private size = 0;
  private timer?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private failure?: unknown;
  reason?: string;
  private stopped = false;
  constructor(
    private structured: boolean,
    private write: (event: RuntimeEvent) => void,
    private interrupt: (reason: string) => void,
  ) {
    if (structured) {
      this.watchdog = setInterval(() => {
        if (this.monitor.stalled(Date.now())) this.trip('报告连续 120 秒无有效输出');
      }, 1000);
      this.watchdog.unref();
    }
  }
  private trip(reason: string) {
    if (this.reason || this.stopped) return;
    this.reason = reason;
    this.interrupt(reason);
  }
  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.failure) throw this.failure;
    if (!this.pending) return;
    const event = this.pending;
    const delta = this.chunks.join('');
    this.pending = undefined;
    this.chunks = [];
    this.size = 0;
    this.write({ method: event.method, params: { ...event.params, delta } });
  }
  push(event: RuntimeEvent) {
    if (this.stopped || this.reason) return;
    if (this.failure) throw this.failure;
    const { method, params } = event;
    const item = params.item as { type?: string; text?: string; id?: string } | undefined;
    if (this.structured) {
      if (method === 'item/agentMessage/delta') {
        if (this.item !== params.itemId) {
          this.monitor = new ReportMonitor();
          this.item = params.itemId;
        }
        const reason = this.monitor.check(String(params.delta ?? ''), Date.now());
        if (reason) {
          this.trip(reason);
          return;
        }
      } else if (method === 'item/completed' && item?.type === 'agentMessage') {
        const reason = item.text && new ReportMonitor().check(item.text, Date.now());
        this.monitor = new ReportMonitor();
        if (reason) {
          this.trip(reason);
          return;
        }
      } else if (method === 'item/started' || method === 'turn/completed') {
        this.monitor = new ReportMonitor();
      }
    }
    if (method.endsWith('Delta') || method.endsWith('/delta')) {
      if (typeof params.delta === 'string') {
        if (
          this.pending &&
          (this.pending.method !== method ||
            this.pending.params.itemId !== params.itemId ||
            this.pending.params.contentIndex !== params.contentIndex ||
            this.pending.params.summaryIndex !== params.summaryIndex)
        )
          this.flush();
        this.pending ??= event;
        this.chunks.push(params.delta);
        this.size += params.delta.length;
        if (this.size >= 16384) this.flush();
        else if (!this.timer)
          this.timer = setTimeout(() => {
            try {
              this.flush();
            } catch (error) {
              this.failure = error;
              this.trip('流式输出保存失败');
            }
          }, 250);
        return;
      }
    }
    this.flush();
    this.write(event);
  }
  finish(text?: string) {
    this.stopped = true;
    clearInterval(this.watchdog);
    this.flush();
    if (this.structured && text && !this.reason)
      this.reason = new ReportMonitor().check(text, Date.now());
    return this.reason;
  }
}
