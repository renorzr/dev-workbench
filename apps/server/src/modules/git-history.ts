import { and, eq } from 'drizzle-orm';
import { actions, deployments, ticketAcceptances, type Db } from '@workbench/database';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../infrastructure/git.js';

const clean = (s: string) =>
  s
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const clip = (s: string, n: number) =>
  Array.from(s).length > n
    ? Array.from(s)
        .slice(0, n - 1)
        .join('') + '…'
    : s;
export function ticketSubject(id: string, title: string) {
  return 'T-' + id.slice(0, 8).toUpperCase() + ' ' + clip(clean(title), 62);
}
export function resultMessage(id: string, title: string, summary: string) {
  // Only the first sentence is intended for Git. Keep operational logs out of history.
  const lead = clean(summary.split(/[。！？\n]/)[0] ?? '');
  const subject =
    lead &&
    lead.length >= 8 &&
    !/^(已执行|已完成任务|测试通过|验证通过|已完成 Git|已确认|本轮验证)/.test(lead)
      ? lead
      : title;
  return ticketSubject(id, subject);
}

const flags = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'rerere.enabled=false',
];
const identity = {
  GIT_COMMITTER_NAME: 'Workbench',
  GIT_COMMITTER_EMAIL: 'workbench@localhost',
  GIT_EDITOR: 'true',
};
type Batch = NonNullable<typeof actions.$inferSelect.reviewBatch>;
export type Replay = NonNullable<Batch['rebased']>[string];
export async function ancestor(repo: string, from: string, to: string) {
  return git(repo, ['merge-base', '--is-ancestor', from, to]).then(
    () => true,
    (e) => {
      if (e.code === 1) return false;
      throw e;
    },
  );
}
// Replay only a linear range on a detached copy. Never rewrite a saved branch,
// run its hooks, or advance other refs via a user's rebase.updateRefs setting.
export async function replay(
  repo: string,
  source: string,
  onto: string,
  previous?: string,
): Promise<Replay | undefined> {
  const base = previous ?? (await git(repo, ['merge-base', onto, source]).catch(() => ''));
  if (!base || base === source || base === onto || !(await ancestor(repo, base, source))) return;
  if (await git(repo, ['rev-list', '--merges', '-1', base + '..' + source])) return;
  const expected = await git(repo, [
    'merge-tree',
    '--write-tree',
    '--merge-base=' + base,
    onto,
    source,
  ]).catch(() => '');
  if (!/^[a-f0-9]{40,64}$/.test(expected)) return;
  const tmp = await mkdtemp(join(tmpdir(), 'workbench-rebase-'));
  const dir = join(tmp, 'copy');
  try {
    await git(repo, [...flags, 'worktree', 'add', '--detach', dir, source]);
    try {
      await git(
        dir,
        [
          ...flags,
          'rebase',
          '--no-update-refs',
          '--no-autostash',
          '--no-rebase-merges',
          '--no-fork-point',
          '--reapply-cherry-picks',
          '--empty=keep',
          '--onto',
          onto,
          base,
        ],
        undefined,
        identity,
      );
      const commit = await git(dir, ['rev-parse', 'HEAD']);
      if (
        (await git(dir, ['rev-parse', 'HEAD^{tree}'])) !== expected ||
        !(await ancestor(dir, onto, commit))
      )
        return;
      return { source, commit, onto, base };
    } catch {
      return;
    } finally {
      await git(repo, [...flags, 'worktree', 'remove', '--force', dir]);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function included(repo: string, source: string, tip: string, proof?: Replay) {
  if (await ancestor(repo, source, tip)) return true;
  if (
    !proof ||
    proof.source !== source ||
    !(await ancestor(repo, proof.commit, tip)) ||
    !(await ancestor(repo, proof.onto, proof.commit)) ||
    !(await ancestor(repo, proof.base, source))
  )
    return false;
  const tree = await git(repo, [
    'merge-tree',
    '--write-tree',
    '--merge-base=' + proof.base,
    proof.onto,
    source,
  ]);
  return tree === (await git(repo, ['rev-parse', proof.commit + '^{tree}']));
}

// Only the exact deployed, accepted batch is evidence for a rewritten result.
// An unrelated cherry-pick or matching file tree is insufficient.
export async function acceptedReplay(
  db: Db,
  repo: string,
  ticketId: string,
  source: string,
  tip: string,
) {
  const record = db
    .select({ rid: ticketAcceptances.resultId, batch: actions.reviewBatch })
    .from(ticketAcceptances)
    .innerJoin(deployments, eq(deployments.id, ticketAcceptances.deploymentId))
    .innerJoin(actions, eq(actions.id, deployments.batchActionId))
    .where(
      and(
        eq(ticketAcceptances.ticketId, ticketId),
        eq(ticketAcceptances.commit, source),
        eq(ticketAcceptances.status, 'COMPLETED'),
      ),
    )
    .get();
  const batch = record?.batch;
  if (
    !record ||
    !batch?.acceptedAt ||
    !batch.commit ||
    batch.inputs[ticketId] !== record.rid ||
    !batch.rebased?.[record.rid]
  )
    return false;
  // Acceptance already verified the replay tree. Polling must not repeat a merge.
  const proof = batch.rebased[record.rid];
  return (
    proof.source === source &&
    (await ancestor(repo, batch.commit, tip)) &&
    (await ancestor(repo, proof.commit, batch.commit))
  );
}
