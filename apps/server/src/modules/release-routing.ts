import type { actionInput } from '@workbench/shared';
import { isReleaseRepair } from '@workbench/shared/release';
import type { z } from 'zod';

export const releasePolicy =
  '远端部署失败先只读排查。需要修改仓库代码、CI 工作流或生产发布脚本时，默认调用 workbench_propose_ticket，描述中写清故障与失败运行、修复目标、本地回归、验收合入后推送和线上核验步骤。用户说“修吧”只代表要修复。不要自行添加“不提交、不推送”的限制再创建主工作区 Action。仅用户明确授权直接提交推送并跟踪发布时可用维护 Action 完成整个流程，必须核对新提交的远端运行和生产结果。纯调查、重试已有发布、工作台本地部署配置或已有 Ticket 的部署维护仍可用原工具。';

// Backstop when the Assistant chooses the maintenance tool despite the routing instructions.
// This decides whether to offer a draft. It never grants permission to publish.
export function releaseDraft(action: z.infer<typeof actionInput>, request: string) {
  if (
    action.executionMode === 'READ_ONLY' ||
    action.type === 'INVESTIGATION' ||
    action.deployAfterTicketId
  )
    return;
  const text = action.description;
  if (!isReleaseRepair(text) && !isReleaseRepair(request)) return;
  const push = /(?:推送|\bpush\b)/i;
  const direct =
    /(?:提交(?:并|后|、|和|再)?推送|(?:直接|立即|请|允许|确认|现在|然后)推送|git push|commit and push)/i;
  const deferred =
    /(?:不|勿|禁止|无需|不要|暂缓|先别|不得|避免)[^。，；\n]{0,14}(?:推送|写远端|发布到生产|push)|(?:no|without|don't|do not)\s+(?:git\s+)?push/i;
  if (
    direct.test(request) &&
    !/[?？]/.test(request) &&
    push.test(text) &&
    !deferred.test(request) &&
    !deferred.test(text) &&
    /(?:核验|验证|跟踪|检查|verify|monitor).{0,24}(?:线上|发布|生产|远端|部署|actions|production|deploy)/i.test(
      text,
    )
  )
    return;
  const detail = text
    .replace(/主工作区/g, 'Ticket 独立工作区')
    .replace(/默认写入主仓库/g, '写入 Ticket 独立工作区');
  const handoff =
    '开发阶段在独立工作区修复并完成本地回归。验收合入后，在「代码」页核对待推送提交，获授权后推送并跟踪对应发布任务，核验线上版本和受影响资源。';
  if (detail.length + handoff.length + 2 > 2000) return null;
  return {
    title: /GitHub\s*Actions/i.test(text)
      ? '修复 GitHub Actions 发布故障'
      : /OSS/i.test(text)
        ? '修复 OSS 发布故障'
        : '修复远端发布故障',
    description: detail + '\n\n' + handoff,
  };
}
