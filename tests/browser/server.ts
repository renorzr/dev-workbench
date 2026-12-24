import { createApp } from '../../apps/server/src/app.js';
import { existsSync } from 'node:fs';
import { TestRuntime, until } from '../helpers.js';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
class BrowserRuntime extends TestRuntime {
  private failOnce = false;
  override async backgroundProcesses() {
    if (this.failOnce) {
      this.failOnce = false;
      throw new Error('simulated list failure');
    }
    return [];
  }
  override async run(options: Parameters<TestRuntime['run']>[0]) {
    if (options.role === 'MONITOR' && options.prompt.includes('BROWSER_HOLD_ANALYSIS'))
      await until(() => !existsSync(resolve(options.cwd, '../hold-analysis')), 15000);
    if (options.role === 'DEVELOPER' && options.prompt.includes('BROWSER_FINALIZE'))
      this.failOnce = true;
    return super.run(options);
  }
}
const { app, workbench } = await createApp({
  webRoot: process.env.E2E_WEB_ROOT,
  databasePath: ':memory:',
  runtimeFactory: () =>
    new BrowserRuntime(async (options) => {
      if (options.role === 'DEVELOPER' && options.prompt.includes('BROWSER_VERIFICATION_COST')) {
        await options.onRequest({
          id: 712,
          method: 'item/tool/call',
          params: {
            tool: 'workbench_estimate_verification',
            callId: 'browser-estimate',
            arguments: {
              stage: '浏览器实测',
              sampleCount: 3,
              sampleSeconds: 36,
              remainingCount: 60,
              spentSeconds: 36,
              overheadSeconds: 6,
            },
          },
        });
      }
      if (
        options.role === 'DEVELOPER' &&
        /BROWSER_(?:LIVE|ENDED)_ANSWER/.test(options.prompt) &&
        !options.prompt.includes('用户已提交的答复')
      ) {
        const request = options.onRequest({
          id: 700,
          method: 'item/tool/call',
          params: {
            tool: 'workbench_ask_user',
            callId: 'browser-answer',
            arguments: { question: '使用哪个搜索服务？' },
          },
        });
        if (options.prompt.includes('BROWSER_ENDED_ANSWER')) void request.catch(() => {});
        else await request;
      }
      if (options.role === 'DEVELOPER' && options.prompt.includes('BROWSER_PAGED_LOG')) {
        for (let i = 1; i <= 19; i++)
          options.onEvent({
            method: 'item/completed',
            params: {
              turnId: 'paged-turn',
              item: { id: 'step-' + i, type: 'agentMessage', text: '步骤 ' + i },
            },
          });
      }
      if (options.role === 'DEVELOPER' && options.prompt.includes('BROWSER_STREAM_LOG')) {
        const payload = { threadId: 'browser-thread', turnId: 'browser-turn' };
        for (const command of ['prepare first', 'prepare second'])
          options.onEvent({
            method: 'item/completed',
            params: {
              ...payload,
              item: {
                id: command,
                type: 'commandExecution',
                command,
                status: 'completed',
                exitCode: 0,
                aggregatedOutput: 'ready\n',
              },
            },
          });
        options.onEvent({
          method: 'item/completed',
          params: {
            ...payload,
            item: {
              id: 'stream-files',
              type: 'fileChange',
              status: 'completed',
              changes: [
                {
                  path: 'src/browser-stream.ts',
                  kind: { type: 'update' },
                  diff: '--- a/src/browser-stream.ts\n+++ b/src/browser-stream.ts\n@@ -1,2 +1,2 @@\n-old value\n+new value\n unchanged context',
                },
                { path: 'src/added.ts', kind: { type: 'add' }, diff: 'new file content' },
                { path: 'src/deleted.ts', kind: { type: 'delete' }, diff: 'deleted file content' },
              ],
            },
          },
        });
        for (const [itemId, text] of [
          ['preparation-message', 'Preparation complete.'],
          ['verification-message', 'Continue with live verification.'],
        ]) {
          options.onEvent({
            method: 'item/agentMessage/delta',
            params: { ...payload, itemId, delta: text },
          });
          options.onEvent({
            method: 'item/completed',
            params: { ...payload, item: { id: itemId, type: 'agentMessage', text } },
          });
        }
        const item = {
          id: 'stream-command',
          type: 'commandExecution',
          command:
            'node --test browser-stream.test.js --test-name-pattern=' + 'long-command-'.repeat(24),
          cwd: options.cwd,
          status: 'inProgress',
        };
        const initialOutput =
          'starting browser stream\n' +
          'unbroken-output-'.repeat(100) +
          '\n' +
          Array.from({ length: 35 }, (_, i) => `progress ${i + 1}\n`).join('');
        options.onEvent({ method: 'item/started', params: { ...payload, item } });
        options.onEvent({
          method: 'item/commandExecution/outputDelta',
          params: { ...payload, itemId: item.id, delta: initialOutput },
        });
        await new Promise((resolve) => setTimeout(resolve, 2500));
        options.onEvent({
          method: 'item/commandExecution/outputDelta',
          params: { ...payload, itemId: item.id, delta: 'live output without reopening\n' },
        });
        await new Promise((resolve) => setTimeout(resolve, 4000));
        options.onEvent({
          method: 'item/completed',
          params: {
            ...payload,
            item: {
              ...item,
              status: 'completed',
              exitCode: 0,
              durationMs: 6500,
              aggregatedOutput: initialOutput + 'live output without reopening\nfinished stream\n',
            },
          },
        });
      }
      if (options.role === 'ASSISTANT' && options.prompt.includes('BROWSER_BATCH'))
        await options.onRequest({
          id: 43,
          method: 'item/tool/call',
          params: {
            tool: 'workbench_propose_tickets',
            callId: 'browser-batch',
            arguments: {
              tickets: [
                {
                  key: 'A',
                  title: 'Batch API',
                  description: 'Implement API with tests.',
                  dependsOn: [],
                },
                {
                  key: 'B',
                  title: 'Batch UI',
                  description: 'Implement UI using the API.',
                  dependsOn: ['A'],
                },
                {
                  key: 'C',
                  title: 'Batch tests',
                  description: 'Verify the complete flow.',
                  dependsOn: ['A', 'B'],
                },
              ],
            },
          },
        });
      else if (
        options.role === 'ASSISTANT' &&
        options.tools?.some((tool) => tool.name === 'workbench_propose_ticket')
      )
        await options.onRequest({
          id: 42,
          method: 'item/tool/call',
          params: {
            tool: 'workbench_propose_ticket',
            callId: 'browser-draft',
            arguments: {
              title: 'Browser proposed Ticket',
              description: '根据聊天需求修复示例文件，并运行测试验证。',
            },
          },
        });
    }),
});
await app.listen({ host: '127.0.0.1', port: 4321 });
let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.once(sig, async () => {
    if (stopping) return;
    stopping = true;
    const ids = workbench.projects.list().map((p) => p.id);
    await app.close();
    for (const id of ids) {
      await rm(resolve('workspaces', id), { recursive: true, force: true });
      await rm(resolve('data/attachments', id), { recursive: true, force: true });
    }
    process.exit(0);
  });
