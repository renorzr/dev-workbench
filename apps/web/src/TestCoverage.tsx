import type { Run, TestCoverage, TestScope } from '@workbench/shared';

export const scopeLabels: Record<TestScope, string> = {
  NONE: '不回归',
  MINIMAL: '最小验证',
  TARGETED: '按影响范围',
  FULL: '全量回归',
};
export const regressionScopeLabels: Record<TestScope, string> = {
  NONE: '不回归',
  MINIMAL: '最小回归',
  TARGETED: '影响范围回归',
  FULL: '全量回归',
};
export const scopeDescriptions: Record<TestScope, string> = {
  NONE: '不运行回归测试；仍核验 Git 合并、冲突、依赖和版本一致性，部署必需检查继续执行。',
  MINIMAL: '仅做直接相关的语法、类型、配置检查和目标行为冒烟；不附加全量回归。',
  TARGETED: '根据实际改动选择受影响模块及直接依赖的测试；不自动升级为全量回归。',
  FULL: '运行项目约定的全量回归，可能耗时较长；长时间实飞等额外场景单独列出。',
};
export function TestCoverageReport({ run }: { run: Run }) {
  const policy = run.resumeContext?.testPolicy as
    { scope?: TestScope; readOnly?: boolean; integration?: boolean } | undefined;
  const estimate = run.resumeContext?.verificationEstimate;
  const raw = run.report?.coverage;
  const coverage =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as TestCoverage) : undefined;
  const labels = policy?.integration ? regressionScopeLabels : scopeLabels;
  const requested = policy?.scope && labels[policy.scope];
  const actual = coverage?.scope && labels[coverage.scope];
  const version = run.resumeContext?.validationSnapshot as
    { head?: string; hash?: string; sourceChanged?: boolean | null } | undefined;
  if (!requested && !coverage) return null;
  const active = ['STARTING', 'RUNNING', 'WAITING_USER', 'INTERRUPTING', 'DEPLOYING'].includes(
    run.status,
  );
  return (
    <section className="test-coverage" aria-label="测试覆盖报告">
      <div className="section-heading">
        <strong>测试覆盖</strong>
        <span className="subtle-tag">
          {policy?.readOnly ? '只读调查' : requested ? `所选：${requested}` : '未记录所选范围'}
        </span>
      </div>
      {typeof estimate === 'string' && <p>最近一次验证估算 · {estimate}</p>}
      {actual && <p>报告范围：{actual}</p>}
      {requested && !coverage && (
        <p className="muted">
          {active ? '执行结束后显示实际覆盖情况。' : '本轮未提供覆盖说明，请结合实际检查记录判断。'}
        </p>
      )}
      {requested && coverage && policy?.scope === 'FULL' && coverage.scope !== 'FULL' && (
        <p className="amber-text">未确认完成所选的全量回归。</p>
      )}
      {requested && coverage && policy?.scope !== 'FULL' && coverage.scope === 'FULL' && (
        <p className="amber-text">报告范围超出所选范围，请核对扩大验证的依据。</p>
      )}
      {coverage?.reason && <p>{coverage.reason}</p>}
      {coverage && (
        <>
          <strong>本轮实际覆盖</strong>
          {Array.isArray(coverage.covered) && coverage.covered.length ? (
            <ul>
              {coverage.covered
                .filter((x) => typeof x === 'string')
                .map((item, i) => (
                  <li key={i}>{item}</li>
                ))}
            </ul>
          ) : (
            <p className="muted">未列出覆盖项。</p>
          )}
          <strong>未覆盖及原因</strong>
          {Array.isArray(coverage.omitted) && coverage.omitted.length ? (
            <ul>
              {coverage.omitted.map((item, i) => (
                <li key={i}>
                  {item.check}：{item.reason}
                  {item.required && <span className="amber-text"> · 必需检查未完成</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">报告未列出未覆盖项。</p>
          )}
          {Array.isArray(coverage.references) && coverage.references.length > 0 && (
            <>
              <strong>历史参考（不计入本轮执行）</strong>
              <ul>
                {coverage.references.map((item, i) => (
                  <li key={i}>
                    <code>Run {item.runId.slice(0, 8).toUpperCase()}</code>：{item.reason}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      {version?.hash && (
        <p className="muted validation-version">
          验证版本：<code>{version.head?.slice(0, 12)}</code> · 快照{' '}
          <code>{version.hash.slice(0, 12)}</code>
          <br />
          {version.sourceChanged === true
            ? '源码已不同于原 Action 报告，本轮只代表当前预览版本。'
            : version.sourceChanged === false
              ? '源码快照与原 Action 报告一致。'
              : '缺少可比较的原报告快照，本轮仅验证当前版本。'}
        </p>
      )}
    </section>
  );
}
