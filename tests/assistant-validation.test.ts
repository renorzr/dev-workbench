import { it, expect } from 'vitest';
import { fixture, until } from './helpers.js';

it.each(['NONE', 'MINIMAL', 'TARGETED', 'FULL'] as const)(
  'Assistant can create an Action with explicit %s scope through the same typed tool',
  async (scope) => {
    const f = await fixture(async (options) => {
      if (options.role !== 'ASSISTANT') return;
      const tool = options.tools?.find((t) => t.name === 'workbench_create_action');
      expect(JSON.stringify(tool?.inputSchema)).toContain('testScope');
      expect(options.prompt).toContain('普通维护默认 TARGETED');
      expect(options.prompt).toContain('仅本轮用户明确选择全量回归');
      await options.onRequest({
        id: 1,
        method: 'item/tool/call',
        params: {
          tool: 'workbench_create_action',
          callId: 'scope-action',
          arguments: { description: 'Only requested maintenance', testScope: scope },
        },
      });
    });
    try {
      const c = f.w.snapshot(f.project.id).conversations[0]!;
      await f.w.agents.chat(c.id, `创建维护 Action，验证范围选择 ${scope}`);
      await until(() => f.w.snapshot(f.project.id).actions[0]?.status === 'COMPLETED');
      expect(f.w.snapshot(f.project.id).actions[0]?.testScope).toBe(scope);
      expect(f.w.snapshot(f.project.id).tickets).toHaveLength(0);
    } finally {
      await f.close();
    }
  },
);
