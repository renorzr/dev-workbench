import type { TestScope } from '@workbench/shared';
import { regressionScopeLabels, scopeDescriptions } from './TestCoverage';
export function RegressionScope({
  value,
  onChange,
  disabled = false,
  ticket = false,
  compact = false,
}: {
  value: TestScope | '';
  onChange: (scope: TestScope) => void;
  disabled?: boolean;
  ticket?: boolean;
  compact?: boolean;
}) {
  return (
    <div className="regression-scope-control">
      <label>
        回归范围
        <select
          aria-label="回归范围"
          value={value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value as TestScope)}
        >
          {value === '' && <option value="">原任务要求</option>}
          {(['NONE', 'MINIMAL', 'TARGETED', 'FULL'] as const).map((scope) => (
            <option key={scope} value={scope}>
              {regressionScopeLabels[scope]}
              {scope === 'TARGETED' ? '（默认）' : ''}
            </option>
          ))}
        </select>
      </label>
      {!compact && value && <p className="muted">{scopeDescriptions[value]}</p>}
      {!compact && (
        <p className="muted">
          {ticket
            ? '仅影响开发测试。恢复时沿用本轮选择，部署必需检查仍会执行。'
            : '用于同步或纳入修改后的回归。合并完整性检查、部署配方必需的构建及站点验证不受此选项影响。'}
        </p>
      )}
    </div>
  );
}
