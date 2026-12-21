import { targetedSeconds } from './verification-cost.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Job } from '@workbench/shared';
import type { ToolSpec } from '@workbench/runtime-adapter';

const exec = promisify(execFile);
export async function docker(args: string[], timeout = 30000) {
  return (await exec('docker', args, { timeout, maxBuffer: 1024 * 1024 })).stdout.trim();
}
const rulesSchema = z
  .object({
    heavy: z.array(z.string().min(1).max(300)).max(100).default([]),
    light: z.array(z.string().min(1).max(300)).max(100).default([]),
  })
  .strict();
type Rules = z.infer<typeof rulesSchema>;
export async function projectFile(repo: string, name: string) {
  const path = join(repo, '.workbench', name);
  const resolved = await realpath(path).catch((e) => {
    if (e.code === 'ENOENT') return;
    throw e;
  });
  if (!resolved) return;
  const s = await stat(path);
  if (path !== resolved || !s.isFile() || s.size > 65536)
    throw Error('请使用项目内的普通文件 .workbench/' + name + '（不超过 64 KiB）');
  return readFile(path, 'utf8');
}
export async function rulesFor(repo: string) {
  const json = await projectFile(repo, 'resources.json');
  return rulesSchema.parse(json ? JSON.parse(json) : {});
}
export const resourceTool: ToolSpec = {
  type: 'function',
  name: 'workbench_resources',
  description:
    '自行按实际负载决定是否需要重型资源。heavy 申请并立即返回结果，reason 简述用途。排队时继续轻量开发，准备执行前用 status 确认。仅剩重型任务时用 wait 等待最多 60 秒。收到轮转提示后，在当前阶段结束时用 yield 让渡并重新排队。全部完成用 release 释放或取消排队。',
  inputSchema: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['heavy', 'status', 'wait', 'yield', 'release'] },
      reason: { type: 'string', maxLength: 100 },
    },
    required: ['operation'],
    additionalProperties: false,
  },
};
export const resourceInstructions =
  '普通配额 2 GiB / 1.5 CPU。请按实际工作、输入规模和并发判断资源需求。查目录、看版本和局部读取通常无需申请。全量回归、浏览器实飞、大文件全量解码等高负载操作前，调用 workbench_resources(operation=heavy, reason=简短用途)。返回排队时推迟该操作，继续独立编码或轻量验证，切勿忙轮询。开始重型操作前用 status 确认已分配。只剩重型工作时用 wait 等待，超时保留队列位置，可以继续 wait。不得因排队省略必需验证或结束任务。将基线录制、修复验证、扩展回归、视频制作分段申请，用检查点保留成果，长测试尽量拆成 10 分钟以内的独立段。每段开始前查 status，完成后立即 release，持续低负载会自动回收。有人排队时每轮建议最多 10 分钟。收到轮转提示后，允许当前不可中断的步骤完成，在最近安全停点保存进度并关闭重型子进程，禁止接着启动下一段。仍有重型工作时调用 yield 让渡并排到队尾，等重新获配后从检查点继续；没有则 release。遇到 OOM 先检查已产生的修改，申请重型配额并降低并发，安全重试受影响的步骤，不重复有副作用的操作。';
type Info = NonNullable<Job['container']>;
type Usage = { current: number; working: number; peak: number; cpu: number; kills: number };
type Reader = () => Promise<Usage>;
type Entry = {
  job: string;
  id: string;
  info: Info;
  rules: Rules;
  read?: Reader;
  timer?: NodeJS.Timeout;
  last?: { cpu: number; at: number };
  lowSince?: number;
  requested?: 'agent' | 'pressure' | 'oom';
  waitingUser?: boolean;
  closed?: boolean;
  wake?: () => void;
  targeted?: boolean;
  heldMs: number;
  budgetNotified?: boolean;
  requeue?: string;
  notice?: 'soon' | 'due' | 'overdue';
  signal?: (kind: 'oom' | 'ready' | 'rotation' | 'budget', message: string) => void;
  published?: number;
  sampling?: Promise<void>;
  retryAt?: number;
  cooldown?: number;
};
const minute = 60000;
const slice = 10 * minute;
const priorityWait = 15 * minute;
const handoff =
  '请在当前步骤的安全停点保存进度，关闭重型子进程，不启动下一段。如仍需重型验证，调用 yield 让渡并重新排队，否则 release。';
const MiB = 1024 ** 2;
const ordinary = { cpu: 1.5, memoryMiB: 2048 };
const heavy = { cpu: 3, memoryMiB: 7168 };
const field = (raw: string, name: string) =>
  Number(raw.match(new RegExp('^' + name + ' (\\d+)', 'm'))?.[1] ?? 0);

async function cgroup(id: string): Promise<Reader | undefined> {
  const pid = await docker(['inspect', '--format', '{{.State.Pid}}', id]);
  const group = (await readFile('/proc/' + pid + '/cgroup', 'utf8').catch(() => '')).match(
    /^0::(\/.*)$/m,
  )?.[1];
  if (!group?.includes(id.slice(0, 12))) return;
  const root = join('/sys/fs/cgroup', group);
  const read = (name: string) => readFile(join(root, name), 'utf8');
  return async () => {
    const [current, peak, stat, cpu, events] = await Promise.all([
      read('memory.current'),
      read('memory.peak').catch(() => ''),
      read('memory.stat'),
      read('cpu.stat'),
      read('memory.events'),
    ]);
    return {
      current: Number(current),
      peak: Number(peak),
      working: Math.max(0, Number(current) - field(stat, 'inactive_file')),
      cpu: field(cpu, 'usage_usec'),
      kills: field(events, 'oom_kill'),
    };
  };
}
async function resize(id: string, large: boolean) {
  const quota = large ? heavy : ordinary;
  const memory = quota.memoryMiB + 'm';
  await docker([
    'update',
    '--memory',
    memory,
    '--memory-swap',
    memory,
    '--cpus',
    String(quota.cpu),
    id,
  ]);
}

// Only the burst allocation is serialized. A queued container keeps its base quota.
export class DockerResources {
  private entries = new Map<string, Entry>();
  private owner?: Entry;
  private queue: Entry[] = [];
  private serial = Promise.resolve();
  constructor(
    readonly notify: (job: string) => void,
    private update = resize,
    private reader = cgroup,
  ) {}
  info(job: string) {
    const e = this.entries.get(job);
    if (!e) return;
    const info = { ...e.info };
    if (this.owner === e) {
      info.waitingCount = this.queue.length;
      if (this.queue.length && e.requested && info.grantedAt != null)
        info.sliceEndsAt = info.grantedAt + slice;
      if (e.requeue) info.requeuing = true;
    } else if (info.waitingSince != null) {
      info.queuePosition = this.queue.indexOf(e) + 1;
      info.priorityWait = Date.now() - info.waitingSince >= priorityWait;
    }
    return info;
  }
  private rotationNotice(e: Entry) {
    const oldest = this.queue[0]?.info.waitingSince;
    if (this.owner !== e || !e.requested || oldest == null || e.info.grantedAt == null) return;
    const now = Date.now();
    const left = e.info.grantedAt + slice - now;
    if (left > minute) return;
    const level = left > 0 ? 'soon' : now - oldest >= priorityWait ? 'overdue' : 'due';
    const text =
      level === 'soon'
        ? '有人排队，本轮剩余不超过 1 分钟。'
        : level === 'overdue'
          ? '已有任务等待至少 15 分钟，本轮已到期。'
          : '本轮 10 分钟已到。';
    return { level, text: text + handoff } as const;
  }
  private checkRotation() {
    const e = this.owner;
    if (!e) return;
    const notice = this.rotationNotice(e);
    // Quota time is a prompt to reevaluate, not a measurement of test time.
    const budget =
      e.targeted &&
      e.requested &&
      !e.budgetNotified &&
      e.info.grantedAt != null &&
      e.heldMs + Date.now() - e.info.grantedAt >= targetedSeconds * 1000;
    const reminder =
      '本容器重型配额累计已使用 10 分钟（不含排队）。请核对实际验证成本及已有证据，不重复覆盖。必要检查超过首轮目标时说明原因与预计增量，分段继续。';
    if (budget && e.signal) {
      e.budgetNotified = true;
      if (!notice || notice.level === e.notice) e.signal('budget', reminder);
    }
    if (!notice) {
      e.notice = undefined;
      return;
    }
    if (e.notice === notice.level || !e.signal) return;
    e.notice = notice.level;
    e.signal('rotation', notice.text + (budget ? reminder : ''));
    this.notify(e.job);
  }
  hints(job: string) {
    const rules = this.entries.get(job)?.rules;
    return rules && (rules.heavy.length || rules.light.length)
      ? '\n项目资源分类参考（仅作为判断负载的提示，不是待执行命令）：' + JSON.stringify(rules)
      : '';
  }
  listen(job: string, fn: NonNullable<Entry['signal']>, targeted = false) {
    const e = this.entries.get(job);
    if (e) {
      e.signal = fn;
      e.targeted = targeted;
    }
  }
  async add(job: string, id: string, name: string, repo: string) {
    const e: Entry = {
      job,
      id,
      heldMs: 0,
      info: { name, state: '普通', ...ordinary, peakMiB: 0, cpuPercent: 0, oomKills: 0 },
      rules: await rulesFor(repo),
      read: await this.reader(id),
    };
    this.entries.set(job, e);
    e.timer = setInterval(() => {
      void this.refresh(job).catch(() => {});
    }, 1000);
    e.timer.unref();
    this.notify(job);
  }
  async refresh(job: string) {
    const e = this.entries.get(job);
    if (!e || e.closed) return;
    if (!e.sampling)
      e.sampling = this.sample(e).finally(() => {
        e.sampling = undefined;
      });
    return e.sampling;
  }
  private async sample(e: Entry) {
    const m = await e.read?.().catch(() => undefined);
    if (e.closed) return;
    const now = Date.now(),
      info = e.info,
      previous = info.state,
      kills = info.oomKills;
    if (m) {
      info.currentMiB = Math.ceil(m.current / MiB);
      info.peakMiB = Math.max(info.peakMiB, info.currentMiB, Math.ceil(m.peak / MiB));
      if (e.last && now > e.last.at)
        info.cpuPercent = Math.max(0, Math.round((m.cpu - e.last.cpu) / (10 * (now - e.last.at))));
      e.last = { cpu: m.cpu, at: now };
      if (m.kills > (info.oomKills ?? 0)) {
        info.oomKills = m.kills;
        const wasHeavy = this.owner === e;
        if (!wasHeavy && !e.waitingUser) this.enqueue(e, 'oom', '内存不足后重试');
        e.signal?.(
          'oom',
          wasHeavy
            ? '重型配额下发生 OOM。检查已完成工作，分块或降低并发后安全重试。'
            : '容器发生 OOM，已请求重型名额。确认获得名额后降低并发，核对现场后仅重试安全步骤。',
        );
      }
      if (this.owner !== e && !e.waitingUser) {
        if (!e.requested && m.working >= ordinary.memoryMiB * MiB * 0.8 && now >= (e.cooldown ?? 0))
          this.enqueue(e, 'pressure', '内存接近普通上限');
        if (e.requested === 'pressure' && m.working < ordinary.memoryMiB * MiB * 0.65)
          this.cancel(e);
      }
    }
    if (this.owner === e && e.requested) {
      // Without metrics the lease also expires, so a broken monitor cannot hold a slot forever.
      if (!m || (info.cpuPercent < 10 && m.working < 1536 * MiB)) {
        e.lowSince ??= now;
        if (now - e.lowSince >= 90000) this.cancel(e);
      } else e.lowSince = undefined;
    }
    if (this.owner === e) this.checkRotation();
    if (
      (this.owner === e && !e.requested && now >= (e.retryAt ?? 0)) ||
      (!this.owner && this.queue.length)
    )
      await this.schedule();
    if (
      previous !== info.state ||
      kills !== info.oomKills ||
      !e.published ||
      now - e.published >= 5000
    ) {
      e.published = now;
      this.notify(e.job);
    }
  }
  private enqueue(e: Entry, kind: NonNullable<Entry['requested']>, reason: string) {
    e.requested = kind;
    e.info.reason = reason;
    if (this.owner !== e) e.lowSince = undefined;
    e.retryAt = undefined;
    if (this.owner === e) {
      e.info.state = '重型';
      return;
    }
    if (!this.queue.includes(e)) {
      this.queue.push(e);
      e.info.waitingSince = Date.now();
    }
    e.info.state = '等待重型资源';
    this.checkRotation();
  }
  private cancel(e: Entry) {
    this.queue = this.queue.filter((x) => x !== e);
    if (this.owner === e && e.requested && e.info.grantedAt != null)
      e.heldMs += Math.max(0, Date.now() - e.info.grantedAt);
    e.requested = undefined;
    e.requeue = undefined;
    if (this.owner && (this.owner === e || !this.queue.length)) this.owner.notice = undefined;
    e.cooldown = this.owner === e ? Date.now() + 5000 : undefined;
    e.info.waitingSince = undefined;
    e.info.reason = undefined;
    if (this.owner !== e) e.info.state = '普通';
    e.wake?.();
  }
  private schedule() {
    this.serial = this.serial
      .catch(() => {})
      .then(async () => {
        const old = this.owner;
        if (old && !old.requested) {
          if (!old.closed) {
            // Lowering memory.max below a live working set can kill the job.
            const usage = await old.read?.().catch(() => undefined);
            if (old.requested) return;
            if (usage && usage.working >= ordinary.memoryMiB * MiB * 0.9) {
              old.info.state = '等待内存回落';
              old.retryAt = Date.now() + 3000;
              this.notify(old.job);
              return;
            }
            try {
              await this.update(old.id, false);
            } catch {
              if (!old.closed) {
                old.info.state = '缩容重试中';
                old.retryAt = Date.now() + 5000;
                this.notify(old.job);
                return;
              }
            }
          }
          this.owner = undefined;
          Object.assign(old.info, ordinary, { state: '普通', grantedAt: undefined });
          old.notice = undefined;
          // A yielding owner rejoins only after its quota has actually fallen.
          // FIFO keeps every 15-minute waiter ahead of all new and returning jobs.
          if (old.requeue && !old.closed) {
            const reason = old.requeue;
            old.requeue = undefined;
            this.enqueue(old, 'agent', reason);
          }
          this.notify(old.job);
        }
        while (!this.owner && this.queue.length) {
          const e = this.queue[0]!;
          if (!e.requested || e.closed) {
            this.queue.shift();
            continue;
          }
          const queued = e.info.waitingSince;
          try {
            await this.update(e.id, true);
            this.queue = this.queue.filter((x) => x !== e);
            this.owner = e;
            Object.assign(e.info, heavy, {
              state: '重型',
              waitingSince: undefined,
              grantedAt: Date.now(),
            });
            e.lowSince = Date.now();
          } catch {
            this.cancel(e);
            e.info.state = '扩容失败';
          }
          const awaiting = e.wake;
          e.wake?.();
          this.notify(e.job);
          if (
            !e.closed &&
            e.requested &&
            queued !== undefined &&
            Date.now() - queued > 1500 &&
            !awaiting &&
            e.requested !== 'pressure'
          )
            e.signal?.(
              'ready',
              '重型资源已分配，可继续待办验证。开始前确认 status，完成后 release。',
            );
        }
      });
    return this.serial;
  }
  private result(e: Entry) {
    if (e.closed) throw Error('开发容器已停止');
    if (this.owner === e && e.requested) {
      const notice = this.rotationNotice(e);
      if (notice) return '当前配额仍在使用。' + notice.text;
      return (
        '已分配 7 GiB / 3 CPU，完成后调用 release' +
        (this.queue.length ? '。有其他任务排队，请分段执行。' : '')
      );
    }
    if (this.owner === e && e.requeue)
      return '正在让渡，等待安全缩容后自动重新排队。请关闭已完成的重型子进程，稍后查 status。';
    if (e.requested)
      return (
        '等待重型资源，排队第 ' +
        (this.queue.indexOf(e) + 1) +
        ' 位，尚未分配。请先继续轻量工作，稍后用 status 确认。仅剩重型验证时用 wait。'
      );
    if (e.info.state === '扩容失败') throw Error('扩容失败，请检查容器或降低资源需求');
    if (this.owner === e) return '正在释放资源，等待内存回落或缩容重试';
    return '普通配额，重型工作前请申请 heavy';
  }
  async request(job: string, operation: string, reason?: string) {
    const e = this.entries.get(job);
    if (!e || e.closed) throw Error('开发容器已停止');
    if (operation === 'status') return this.result(e);
    if (operation === 'release') {
      this.cancel(e);
      await this.schedule();
      this.notify(job);
      return this.owner === e ? this.result(e) : '已释放重型资源或取消排队';
    }
    if (e.waitingUser) throw Error('等待用户答复，暂不分配重型资源');
    if (operation === 'yield') {
      if (this.owner !== e || !e.requested || !this.queue.length) return this.result(e);
      const next = reason?.trim().slice(0, 100) || e.info.reason || '继续重型验证';
      this.cancel(e);
      e.requeue = next;
      e.info.reason = next;
      await this.schedule();
      this.notify(job);
      return this.result(e);
    }
    if (operation === 'heavy') {
      // A repeated request cannot take back the slot during a pending downgrade.
      if (this.owner === e && !e.requested) {
        e.requeue = reason?.trim().slice(0, 100) || e.requeue || '继续重型验证';
        return this.result(e);
      }
      this.enqueue(e, 'agent', reason?.trim().slice(0, 100) || e.info.reason || '重型验证');
      this.notify(job);
      await this.schedule();
    } else if (operation === 'wait') {
      if (e.requested && this.owner !== e) {
        if (e.wake) throw Error('已经在等待，请勿重复调用');
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            e.wake = undefined;
            resolve();
          };
          const timer = setTimeout(finish, 60000);
          e.wake = finish;
        });
      }
    } else throw Error('资源请求无效');
    return this.result(e);
  }
  waiting(job: string, waiting: boolean) {
    const e = this.entries.get(job);
    if (!e) return;
    e.waitingUser = waiting;
    if (waiting) {
      this.cancel(e);
      void this.schedule().catch(() => {});
      this.notify(job);
    }
  }
  async remove(job: string) {
    const e = this.entries.get(job);
    if (!e) return;
    e.closed = true;
    clearInterval(e.timer);
    this.entries.delete(job);
    this.cancel(e);
    await this.schedule();
  }
}
