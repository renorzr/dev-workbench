import { z } from 'zod';
import type { TestScope } from '@workbench/shared';
import type { ToolSpec } from '@workbench/runtime-adapter';

export const targetedSeconds = 600;
const estimateInput = z
  .object({
    stage: z.string().trim().min(1).max(100),
    sampleCount: z.number().int().positive().max(1e12),
    sampleSeconds: z.number().positive().max(1e7),
    remainingCount: z.number().int().nonnegative().max(1e12),
    spentSeconds: z.number().nonnegative().max(1e7),
    overheadSeconds: z.number().nonnegative().max(1e7),
  })
  .strict();

export const estimateTool: ToolSpec = {
  type: 'function',
  name: 'workbench_estimate_verification',
  description:
    '估算重型验证耗时，不执行命令。stage 是阶段名称，sampleCount 和 sampleSeconds 是代表样本数及总秒数，remainingCount 是同类剩余数量（不再计入已完成样本），spentSeconds 是本轮已用于重型验证的累计秒数（含试跑和之前各阶段，不含排队），overheadSeconds 是剩余准备、预热和其他阶段的预计总秒数。按相同单位计算。',
  inputSchema: z.toJSONSchema(estimateInput),
};

export function estimateVerification(args: unknown, scope: TestScope, targetedBatch = false) {
  if (scope === 'NONE') throw Error('本轮不回归');
  const { stage, sampleCount, sampleSeconds, remainingCount, spentSeconds, overheadSeconds } =
    estimateInput.parse(args);
  if (spentSeconds < sampleSeconds) throw Error('已用时间须包含试跑时间');
  const unit = sampleSeconds / sampleCount;
  const total = Math.ceil(spentSeconds + remainingCount * unit + overheadSeconds);
  if (!Number.isSafeInteger(total)) throw Error('估算超出范围，请检查样本单位');
  const summary =
    stage +
    ' · 试跑 ' +
    sampleCount +
    ' 项用时 ' +
    sampleSeconds +
    ' 秒，累计已用 ' +
    spentSeconds +
    ' 秒，剩余 ' +
    remainingCount +
    ' 项，另计 ' +
    overheadSeconds +
    ' 秒，预计合计 ' +
    total +
    ' 秒。';
  if (scope !== 'TARGETED')
    return summary + (scope === 'FULL' ? '分段完成全部必需检查。' : '仅完成授权的最小检查。');
  if (targetedBatch)
    return (
      summary +
      (total > targetedSeconds ? '超过首轮 10 分钟目标。' : '') +
      '组合验证只按新增风险扩测。代表场景已覆盖交互且无异常时停止同类扩样。若仍有必测缺口、实例特有差异、异常或明确要求，说明依据后仅补相关项，必要时分段完成。'
    );
  if (total <= targetedSeconds)
    return summary + '在首轮 10 分钟目标内，证据充分即可结束，不必用满预算。';
  const fit = Math.max(0, Math.floor((targetedSeconds - spentSeconds - overheadSeconds) / unit));
  return (
    summary +
    '超过首轮 10 分钟目标，按当前估算还可容纳 ' +
    Math.min(fit, remainingCount) +
    ' 项同类检查。先复用结果、精简可选样本。必需项超时请说明原因和预计增量，保存检查点并分段继续，不得漏验。'
  );
}

export function costInstructions(scope: TestScope) {
  if (scope === 'NONE') return '';
  return `
重型验证成本控制（仅限已授权的检查，不增加测试范围）：
- 浏览器回放、模型渲染、大文件处理、构建等昂贵检查先用有效的同版本计时或少量代表样本试跑。轻量任务直接做。不可拆分的操作只执行一次，按历史或首段进度估算，不为估算重复构建或执行有副作用的命令。
- 扩大验证前调用 workbench_estimate_verification，计入前后版本、预热、加载、重复次数和此前各段，排队不计时。缺少可比数据时说明不确定性，不编造测量。实际成本变化明显时重新估算。
- ${scope === 'TARGETED' ? '首轮重型验证合计以 10 分钟为目标，跨阶段及资源轮转累计。先冒烟，再测受影响路径，证据充分即停止扩样。只因异常、覆盖缺口或明确验收要求扩大。超出目标先说明必要性和预计增量，再分段继续，无需等待批准。' : '按所选范围执行，不因估算扩大或降低范围。'}
- 复用同一版本、输入和配置下的有效成果。一次回放同步采集截图、渲染计时和状态，视频复用已有帧。动态异常保留连续关键片段，对照固定路径与随机种子。独立性能基准仅在明确要求、发现退化或现有计时不可比时补做，软件渲染不能代表真实 GPU。大文件检查能合并为一遍流式读取时避免反复扫描。
- 记录检查点，仅重试受影响步骤。重型验证在 diagnostics 记录试跑、估算、实际耗时、复用项及扩测依据。不能用抽样代替必需的完整检查，不能以超时为由省略验收或停止工作。`;
}
