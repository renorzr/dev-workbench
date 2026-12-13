import { it, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { actions, jobs, runs } from '@workbench/database';
import { executionReportSchema } from '@workbench/shared';
import {
  executionOutputSchema,
  executionResumeInstructions,
} from '../apps/server/src/modules/execution-policy.js';
import { fixture, until } from './helpers.js';
import type { RunOptions } from '@workbench/runtime-adapter';

function assertStrictSchema(value: unknown) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach(assertStrictSchema);
    return;
  }
  const node = value as Record<string, unknown>;
  if (node.type === 'object') {
    expect(node.additionalProperties).toBe(false);
    expect([...((node.required as string[]) ?? [])].sort()).toEqual(
      Object.keys(node.properties as object).sort(),
    );
  }
  Object.values(node).forEach(assertStrictSchema);
}
it.each([false, true])(
  'sends a strict model schema (scoped=%s) while accepting legacy stored reports',
  (scoped) => {
    const schema = executionOutputSchema(scoped);
    assertStrictSchema(schema);
    expect(Object.keys(schema.properties ?? {}).includes('coverage')).toBe(scoped);
    expect(
      executionReportSchema.parse({
        outcome: 'COMPLETED',
        summary: 'legacy',
        tests: [],
        remaining: [],
      }).coverage,
    ).toBeUndefined();
  },
);

it('resumes with bounded context and output while retaining full snapshots for recovery checks', async () => {
  const seen: RunOptions[] = [];
  const f = await fixture(async (o) => {
    if (o.role !== 'MONITOR') {
      assertStrictSchema(o.outputSchema);
      seen.push(o);
    }
  });
  try {
    const action = f.w.tasks.createAction(f.project.id, {
      description: 'Keep the existing edits and finish related checks',
      testScope: 'TARGETED',
    });
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED');
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === action.id)!;
    const previous = f.w.snapshot(f.project.id).runs.find((r) => r.jobId === job.id)!;
    const binaryDiff = 'BINARY_PATCH_MUST_NOT_ENTER_PROMPT' + 'x'.repeat(1_200_000);
    f.store.db
      .update(runs)
      .set({
        resumeContext: {
          ...previous.resumeContext,
          startSnapshot: { head: 'prior-head', status: 'UU file', diff: binaryDiff },
          confirmedSnapshot: { head: 'prior-head', status: 'UU file', diff: binaryDiff },
        },
        report: { ...previous.report, git: { diff: binaryDiff } },
        output: 'previous output '.repeat(100_000),
      })
      .where(eq(runs.id, previous.id))
      .run();
    f.store.db.update(jobs).set({ status: 'FAILED' }).where(eq(jobs.id, job.id)).run();
    f.store.db.update(actions).set({ status: 'FAILED' }).where(eq(actions.id, action.id)).run();
    await f.w.scheduler.resume(f.project.id, job.id, true);
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED');
    expect(seen).toHaveLength(2);
    expect(seen[1]!.prompt.length).toBeLessThan(64_000);
    expect(seen[1]!.prompt).not.toContain('BINARY_PATCH_MUST_NOT_ENTER_PROMPT');
    expect(seen[1]!.prompt).toContain('TARGETED');
    expect(seen[1]!.prompt).toContain('已截断');
    const stored = f.store.db.select().from(runs).where(eq(runs.id, previous.id)).get()!;
    expect((stored.resumeContext?.startSnapshot as { diff: string }).diff).toBe(binaryDiff);
    expect((stored.report?.git as { diff: string }).diff).toBe(binaryDiff);
  } finally {
    await f.close();
  }
});

it('omits giant snapshot bodies and bounds report text independently of saved metadata', () => {
  const previous = {
    id: 'old-run',
    resumeContext: {
      startSnapshot: { head: 'abc', status: 'M file', diff: 'binary'.repeat(1_000_000) },
    },
    report: { summary: 's'.repeat(100_000), git: { diff: 'binary'.repeat(1_000_000) } },
    output: 'o'.repeat(100_000),
  };
  const text = executionResumeInstructions(previous);
  expect(text.length).toBeLessThan(50_000);
  expect(text).not.toContain('binarybinary');
  expect(previous.resumeContext.startSnapshot.diff.length).toBe(6_000_000);
});
