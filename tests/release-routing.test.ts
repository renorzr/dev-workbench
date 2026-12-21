import { it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { messages } from '@workbench/database';
import { actionInput } from '@workbench/shared';
import { releaseDraft } from '../apps/server/src/modules/release-routing.js';
import { fixture, until } from './helpers.js';

const description =
  '在云际项目主工作区修复 GitHub Actions 的 OSS 发布脚本 ops/publish-oss-site.mjs。核对 6 张图片并保留哈希校验，不推送、不写远端。';
it('redirects a misclassified production repair to one actionable draft, without queueing writes', async () => {
  const f = await fixture(async (options) => {
    if (options.role !== 'ASSISTANT') return;
    expect(options.prompt).toContain('远端部署失败先只读排查');
    const call = {
      id: 51,
      method: 'item/tool/call',
      params: { tool: 'workbench_create_action', callId: 'misroute', arguments: { description } },
    };
    const result = await options.onRequest(call);
    expect(JSON.stringify(result)).toContain('actionCreated');
    expect(await options.onRequest(call)).toEqual(result);
  });
  try {
    const c = f.w.snapshot(f.project.id).conversations[0]!;
    const reply = await f.w.agents.chat(c.id, '修吧');
    const get = () => f.store.db.select().from(messages).where(eq(messages.id, reply!.id)).get();
    await until(() => get()?.status === 'COMPLETED');
    const draft = get()?.ticketDraft;
    expect(draft?.description).toContain('6 张图片');
    expect(draft?.description).not.toContain('主工作区');
    expect(draft?.description).toContain('验收合入后');
    expect(draft?.ticketId).toBeNull();
    const snap = f.w.snapshot(f.project.id);
    expect(snap.actions).toHaveLength(0);
    expect(snap.jobs).toHaveLength(0);
    expect(snap.tickets).toHaveLength(0);
  } finally {
    await f.close();
  }
});
it('keeps read-only investigations, local deployment maintenance and explicit end-to-end repairs available', () => {
  for (const input of [
    { description, executionMode: 'READ_ONLY' },
    { description: '修复本地 .workbench/deploy.json' },
    { description: '重试 GitHub Actions 部署' },
    { description, deployAfterTicketId: 'existing' },
  ])
    expect(releaseDraft(actionInput.parse(input), '修吧')).toBeUndefined();
  const direct = actionInput.parse({
    description: '修复 GitHub Actions 发布脚本，提交并推送，验证线上版本',
  });
  expect(releaseDraft(direct, '修吧')).toBeTruthy();
  expect(releaseDraft(direct, '不要提交并推送')).toBeTruthy();
  expect(releaseDraft(direct, '请提交并推送，验证线上结果')).toBeUndefined();
  expect(
    releaseDraft(actionInput.parse({ description }), '请提交并推送，验证线上结果'),
  ).toBeTruthy();
});
