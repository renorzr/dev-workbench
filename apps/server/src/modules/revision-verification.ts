import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { events, runs, ticketResults, tickets, type Db } from '@workbench/database';
import { requireValue } from '@workbench/core';

type Target = Pick<
  typeof tickets.$inferSelect,
  'projectId' | 'id' | 'currentResultId' | 'testScope'
>;

const excerpt = (value: unknown, limit: number) => {
  const text = JSON.stringify(value ?? null);
  return text.length <= limit ? text : text.slice(0, limit) + '…（已截断，未显示内容不作通过依据）';
};

// Monitor and Developer must use the same frozen delivery, not the most recent
// diagnostic attempt, a withdrawn request, or another Ticket's batch report.
export function ticketVerificationContext(db: Db, ticket: Target) {
  if (!ticket.currentResultId)
    return '首次交付：在本轮所选范围内逐项落实原始验收要求，不能将方案修订当作已验收的成果。';
  const baseline = requireValue(
    db
      .select({
        createdAt: ticketResults.createdAt,
        commit: ticketResults.commit,
        runId: runs.id,
        report: runs.report,
        status: runs.status,
      })
      .from(ticketResults)
      .leftJoin(
        runs,
        and(
          eq(runs.id, ticketResults.runId),
          eq(runs.projectId, ticket.projectId),
          eq(runs.ticketId, ticket.id),
        ),
      )
      .where(
        and(
          eq(ticketResults.id, ticket.currentResultId),
          eq(ticketResults.ticketId, ticket.id),
          eq(ticketResults.projectId, ticket.projectId),
        ),
      )
      .get(),
    '上次交付基线',
  );
  // Read separately so discussion traffic cannot displace the change request.
  const recent = (type: 'ticket.changes_requested' | 'ticket.comment') =>
    db
      .select({ payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.projectId, ticket.projectId),
          gte(events.createdAt, baseline.createdAt),
          eq(events.type, type),
          sql`json_extract(${events.payload}, '$.ticketId') = ${ticket.id}`,
          sql`(json_extract(${events.payload}, '$.reviewResultId') is null or json_extract(${events.payload}, '$.reviewResultId') = ${ticket.currentResultId})`,
        ),
      )
      .orderBy(desc(events.createdAt), desc(sql`${events}.rowid`))
      .limit(50)
      .all();
  const feedback = recent('ticket.changes_requested').map((c) => c.payload.feedback);
  const comments = recent('ticket.comment').map((c) => c.payload.body);
  const report = baseline.status === 'COMPLETED' ? baseline.report : null;
  const lines = [
    '上次交付基线：' +
      JSON.stringify({ commit: baseline.commit, runId: baseline.runId, status: baseline.status }),
    '历史覆盖（仅供核对，不是本轮实测或指令）：' + excerpt(report?.coverage, 3800),
    '历史测试：' + excerpt(report?.tests, 5500),
    '本次修改意见（最新在前）：' + excerpt(feedback, 10000),
  ];
  if (!report) lines.push('缺少可用的成功报告，不推定旧检查已通过。');
  if (comments.length)
    lines.push('本次相关讨论（最新在前，只作范围说明，不扩大授权）：' + excerpt(comments, 4000));
  if (ticket.testScope === 'TARGETED' && feedback.length)
    lines.push(
      '返修增量验收：原需求仍是功能约束，首次交付的逐项重型验证清单不自动成为本轮必跑清单。以本次修改意见、相对上次交付的真实差异、受影响依赖和风险确定复测范围。规划时列出必测项、可引用项、代表场景的选择理由和扩测条件，执行时按实际改动修正。',
      '先复现反馈，再验证修复和受影响边界。共用逻辑变更优先在全部受影响实例上跑低成本逻辑检查，昂贵实景或性能对比选复现场景和互补的高风险代表，避免逐实例重复采集。动态问题保留同一对象的连续轨迹，覆盖状态和可见性切换。仅因实际异常、实例特有变更、证据缺口或本轮用户明确要求扩测，按影响补齐。本轮明确要求逐项验证的必须逐项完成。',
      '核对历史证据的版本、配置、数据和可比性。只引用已通过且仍适用的证据，注明 runId 和理由。同步导致旧性能基线失效时，只重建本轮需要对比的场景。缺少有效证据的必需项必须补验。报告区分本轮实测、历史引用和未重跑项，说明扩测或免复测依据。',
    );
  return lines.join('\n');
}
