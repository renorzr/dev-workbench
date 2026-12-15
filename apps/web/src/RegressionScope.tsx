import { useId, useState } from 'react';
import { CircleHelp } from 'lucide-react';
import type { TestScope } from '@workbench/shared';
import { regressionScopeLabels, scopeDescriptions } from './TestCoverage';

export function RegressionScope({
  value,
  onChange,
  disabled = false,
  ticket = false,
}: {
  value: TestScope | '';
  onChange: (scope: TestScope) => void;
  disabled?: boolean;
  ticket?: boolean;
}) {
  const hintId = useId();
  const [showHint, setShowHint] = useState(false);
  if (disabled) return <p>回归范围 · {value ? regressionScopeLabels[value] : '原任务要求'}</p>;
  return (
    <div className="regression-scope-control">
      <label className="regression-scope-label">
        回归范围
        <select
          aria-label="回归范围"
          aria-describedby={hintId}
          value={value}
          onChange={(e) => onChange(e.target.value as TestScope)}
        >
          {value === '' && <option value="">原任务要求</option>}
          {(['NONE', 'MINIMAL', 'TARGETED', 'FULL'] as const).map((scope) => (
            <option key={scope} value={scope}>
              {regressionScopeLabels[scope]}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        aria-label="回归范围说明"
        aria-describedby={hintId}
        onMouseEnter={() => setShowHint(true)}
        onMouseLeave={() => setShowHint(false)}
        onFocus={() => setShowHint(true)}
        onBlur={() => setShowHint(false)}
        onClick={() => setShowHint(true)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setShowHint(false);
        }}
      >
        <CircleHelp size={14} />
      </button>
      <span id={hintId} role="tooltip" hidden={!showHint}>
        {value && scopeDescriptions[value]}
        {ticket ? '恢复开发时沿用本次选择。' : '同步后仍会检查合并完整性。'}
        {value !== 'NONE' && '部署必需检查照常执行。'}
      </span>
    </div>
  );
}
