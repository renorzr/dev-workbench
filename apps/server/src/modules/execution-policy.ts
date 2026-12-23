import { z } from 'zod';
import {
  testScopeLabels,
  testCoverageSchema,
  executionReportSchema,
  type TestScope,
  type Run,
} from '@workbench/shared';
export type ExecutionReport = z.infer<typeof executionReportSchema>;
// Stored reports accept old records without coverage. The model's strict output
// schema must require every property, including coverage on scoped Actions.
const evidenceSchema = z.object({
  rechecks: z.array(
    z.object({
      failedCommand: z.string(),
      passedCommands: z.array(z.string()),
      reason: z.string(),
    }),
  ),
});
export function executionOutputSchema(scoped: boolean, evidence = false) {
  if (evidence)
    return z.toJSONSchema(
      executionReportSchema.extend({ coverage: testCoverageSchema, ...evidenceSchema.shape }),
    );
  return z.toJSONSchema(
    scoped
      ? executionReportSchema.extend({ coverage: testCoverageSchema })
      : executionReportSchema.omit({ coverage: true }),
  );
}
const promptExcerpt = (text: string, limit: number) =>
  text.length <= limit ? text : text.slice(0, limit) + '\n[已截断；请按需读取工作区和执行日志]';
export function executionResumeInstructions(
  previous: Pick<Run, 'id' | 'resumeContext' | 'report' | 'output'>,
) {
  const original = previous.resumeContext ?? {};
  const context: Record<string, unknown> = { previousRunId: previous.id };
  for (const key of [
    'originalBaseCommit',
    'diagnosticRound',
    'automaticRecoveryAttempts',
    'testPolicy',
    'verificationEstimate',
    'validationSnapshot',
    'userConfirmedChanged',
    'runtimeRecovery',
    'resourceWarning',
    'maintenanceActionIds',
    'maintenanceSummary',
    'answerResumeQuestionId',
  ])
    if (original[key] !== undefined) context[key] = original[key];
  // Historical records may contain a full patch. Keep it out of the prompt.
  for (const key of ['startSnapshot', 'snapshot', 'confirmedSnapshot', 'preMaintenanceSnapshot']) {
    const snapshot = original[key] as { head?: string; status?: string; diff?: string } | undefined;
    if (snapshot)
      context[key] = {
        head: snapshot.head,
        status: promptExcerpt(snapshot.status ?? '', 2000),
        ...(snapshot.diff === undefined ? {} : { diffChars: snapshot.diff.length }),
      };
  }
  const report: Record<string, unknown> = {};
  for (const key of ['outcome', 'summary', 'tests', 'remaining', 'diagnostics', 'coverage'])
    if (previous.report?.[key] !== undefined) report[key] = previous.report[key];
  return `恢复上下文摘要：${promptExcerpt(JSON.stringify(context), 12000)}\n之前报告摘要：${promptExcerpt(JSON.stringify(report), 24000)}\n之前输出摘要：${promptExcerpt(previous.output, 12000)}\n完整工作区快照保留用于恢复核验，不附带二进制补丁或完整 Diff；请用 git status、git diff 按需查看当前相关源码。优先解决上次未完成的诊断与验收，必须采取基于新证据的下一步，不要仅重复上次失败的流程。先检查现有修改再继续，避免重复已完成的操作。`;
}
export type ActionTestPolicy = {
  scope: TestScope;
  type: string;
  readOnly: boolean;
  validationOnly: boolean;
  willDeploy: boolean;
  integration?: boolean;
  batchReview?: boolean;
};
function scopeInstructions(scope: TestScope): string {
  return scope === 'NONE'
    ? '用户明确选择不回归：不运行回归测试，不追加语法、类型、单测、冒烟或全量测试命令，不因项目默认测试流程自行升级。仅完成本次授权操作及必要的 Git 合并、冲突、依赖和版本一致性核验；这些核验写入 coverage.covered，tests 可以为空。必须在 omitted 中如实列出未运行回归及用户选择的原因，不得声称测试通过。Backend 部署配方中必需的构建与站点验证仍按配方执行。'
    : scope === 'MINIMAL'
      ? '只做直接相关的语法、类型、配置检查及目标行为冒烟。文档、忽略规则或纯配置说明不需要业务构建、飞行测试或全量回归。不能因项目存在全套测试就全部运行。'
      : scope === 'TARGETED'
        ? '先查看实际改动及直接依赖，运行受影响模块的定向检查。同步主分支若仅涉及文档、忽略规则等，不重跑业务全测。涉及核心逻辑或冲突解决时，扩大到相关模块；超出本次范围的全量回归、长时间实飞等列为后续补测建议，不自动升级为全量。'
        : '执行项目约定的全量回归，明确列出覆盖的测试集。不得自行降级为定向或最小验证。长时间实飞、挂机、外部付费等额外场景须在本次任务明确纳入，否则列为范围之外的检查，不擅自追加。';
}
export function ticketTestInstructions(scope: TestScope, willDeploy: boolean) {
  return `Ticket 验证策略（本轮选择优先于旧方案、项目默认流程和历史报告）：
本次验证范围：${scope}（${testScopeLabels[scope]}）
- ${scopeInstructions(scope)}
- 先列明改动、受影响模块及验证依据。返修以上次交付提交为基线，区分本轮修改和同步引入的变更。检查命令实际选集，非 FULL 时若自动退回全量则改用定向命令。仅 FULL 允许全量回归，并说明触发依据。
- 恢复或返修先对照已有报告和工作区日志，检查源码、依赖、配置、资源及测试输入。仍适用的已通过检查不重复执行，写入 references 并注明证据及适用原因。历史参考不算本轮实测，不得替代 FULL 要求。证据不足时按本轮范围补测。
- 仅用于列出候选测试的自动选测工具若失败，保留失败原因和替代依据到 diagnostics。仅当明确的替代检查覆盖所需范围且全部通过时，才可按实际测试结果交付。选测探测本身不列入 tests，不得隐去真实测试失败、必需检查失败或覆盖缺口。收尾复核时优先引用原运行的证据，不重做已完成的开发和素材。
- 失败先定位并单项复测。同一命令按执行顺序记录。拆分复测时，逐项在 diagnostics 保留原失败、原因和对应复测证据，tests 列最终实测结果。未解决的失败仍标 FAILED，不能把未完成的组合命令记为通过。无关文档或图集链接改动不得中断或重启已有回归。长流程仅运行本轮范围内用户明确要求的场景，优先使用有效检查点，保留明确要求的完整流程。记录耗时和重跑依据。
- ${willDeploy ? 'Backend 会执行必需构建和站点验证，不提前重复，诊断确需时说明原因。' : '本项目不自动部署，不额外启动部署流程。'}
- coverage 必填，scope 如实记录实际范围，reason 说明依据，covered 列实际覆盖，omitted 列未测项和原因，必需但未完成的标 required=true，references 只引用本 Ticket 可核实的历史 runId。tests 只列本轮执行，未运行的可选项放 omitted。`;
}
export const ticketReportError = '测试报告与 Ticket 回归范围不符或仍有失败项';
export function validateTicketReport(report: ExecutionReport, scope: TestScope) {
  if (report.outcome !== 'COMPLETED') return report;
  report = batchChecks(report);
  const actual = report.coverage?.scope;
  const order: TestScope[] = ['NONE', 'MINIMAL', 'TARGETED', 'FULL'];
  if (
    !actual ||
    order.indexOf(actual) > order.indexOf(scope) ||
    (scope === 'NONE' && report.tests.length > 0) ||
    (scope !== 'NONE' && actual === 'NONE') ||
    report.tests.some((t) => t.result === 'FAILED')
  )
    return {
      ...report,
      outcome: 'FAILED' as const,
      summary: ticketReportError,
      diagnostics: [
        ...report.diagnostics,
        ...report.tests
          .filter((t) => t.result === 'FAILED')
          .map((t) => '待核对失败项：' + t.command),
        `所选范围 ${scope}，报告范围 ${actual ?? '缺失'}。请核对证据，不重复已完成的检查。`,
      ],
    };
  return validateActionReport(report, scope, false);
}
export function actionTestInstructions(policy: ActionTestPolicy) {
  const scope =
    policy.batchReview && policy.scope === 'TARGETED'
      ? '只验证本次合并新增的交互、冲突解决、受影响的边界及必要证据缺口。先核对固定成果和差异，按风险选代表用例，不得因核心模块有改动就重跑整个模块。'
      : scopeInstructions(policy.scope);
  return `Action 验证策略（本轮明确范围，通用交付描述不扩大此范围）：
本次验证范围：${policy.scope}（${testScopeLabels[policy.scope]}）
- ${scope}
- 执行前简要列出本轮检查和选择依据，随后直接执行，不为常规测试反复询问用户。用户点名命令时尊重指定范围，不自动追加整套测试。已完成且仍适用的本轮检查不因诊断、恢复或整理报告而重复运行。
- ${policy.readOnly ? '只读调查：仅阅读和核实，不安装依赖、不运行会写入项目的测试，不附带研发测试流程；tests 可为空，coverage.covered 写实际调查范围。' : policy.type === 'COMMAND' && policy.scope !== 'FULL' ? '指定命令 Action：执行用户要求的命令并报告实际结果，不额外启动全量回归，不借检查修改无关业务源码。' : '按本次实际改动选择必要检查，不测试与任务无关的模块。'}
- ${policy.validationOnly ? '验证补测：仅运行检查，不得修改业务源码，不重复原 Action 的修改、提交、推送或部署操作。测试失败如实报告，不自动修复业务代码；不得修改锁文件或配置来绕过失败。源码版本已绑定，变更后须重新预览创建验证。' : '普通维护只完成本次授权操作，不把小型 Action 扩展成重新开发和发布整个项目。'}
- ${policy.willDeploy ? 'Backend 随后执行冻结部署配方中的构建和站点验证。不要为交付流程预先重复同一构建或测试命令；仅在需要定位本轮构建问题或用户明确要求时预先构建并说明原因。此范围不绕过部署配方、版本及真实站点检查，也不得私改配方跳过必要步骤。' : '本 Action 没有自动部署要求，不为满足通用研发交付描述自发构建或部署。'}
- 最终 JSON 必须包含 coverage：scope（实际完成的 NONE/MINIMAL/TARGETED/FULL；NONE 明确表示未运行回归）、reason（选择依据）、covered（实际覆盖）、omitted（[{check,reason,required}]，未测项及原因；本次必需但未完成的检查 required=true）、references（[{runId,reason}]，仅同项目历史参考，可为空）。未纳入范围的可选检查放 omitted，不写成已通过，也不与本轮必需检查混淆。
- 历史参考不计入本轮执行：尚未启用自动测试或构建复用，不得用旧版本报告声称本版本已测试。tests 仅记录本轮实际执行或本轮必需而未运行的检查。全量请求必须提供全量覆盖说明和实际测试结果，否则不能声称已完成全量回归。`;
}
export function validateActionReport(
  report: ExecutionReport,
  scope: TestScope | null,
  validationOnly: boolean,
) {
  if (!scope || report.outcome !== 'COMPLETED') return report;
  const missing =
    report.coverage?.omitted.filter((check) => check.required).map((check) => check.check) ?? [];
  if (scope === 'NONE' && report.coverage?.scope !== 'NONE')
    missing.push('选择不回归时须明确记录未运行回归测试');
  if (
    scope === 'FULL' &&
    (report.coverage?.scope !== 'FULL' ||
      !report.coverage.covered.length ||
      !report.tests.some((test) => test.result === 'PASSED'))
  )
    missing.push('缺少全量覆盖说明或本轮实际通过的测试记录');
  if (
    (validationOnly || scope === 'FULL' || scope === 'NONE') &&
    report.tests.some((test) => test.result !== 'PASSED')
  )
    missing.push('本轮仍有失败或未执行的必需检查');
  if (!missing.length) return report;
  return {
    ...report,
    outcome: 'FAILED' as const,
    summary: '所选验证范围尚未完成',
    diagnostics: [...report.diagnostics, ...missing],
  };
}
export function executionFileContext(options: {
  projectRoot: string;
  workspaceRoot: string;
  readOnly: boolean;
}) {
  const { projectRoot, workspaceRoot, readOnly } = options;
  const writeScope =
    projectRoot === workspaceRoot
      ? '两者相同时，按本任务已有授权在该工作目录操作。修改前检查现有变更，保留用户和其他任务的工作，不覆盖无关文件。'
      : '仅在 workspaceRoot 内修改源码、部署配置和脚本、安装依赖、执行测试及生成产物。主项目目录仅供只读查找，禁止修改 projectRoot 的文件或通过绝对路径、链接、脚本写回主项目；不得切换或修改默认分支。共享 Git 元数据仅用于当前任务分支的正常 Git 操作。';
  return `项目文件上下文（路径为 JSON 字符串）：
- 主项目目录 projectRoot：${JSON.stringify(projectRoot)}
- 当前任务工作目录 workspaceRoot：${JSON.stringify(workspaceRoot)}
- ${readOnly ? '本次为只读调查：两个目录均只读，不创建文件、符号链接或运行会写入项目的命令。' : writeScope}
- 任务源码和固定上游成果以 workspaceRoot 为准，不用主项目目录的源码替换或绕过当前 Ticket 的版本。先查阅适用的 AGENTS.md、项目文档及当前工作区中调用脚本的配置/凭证加载逻辑。
- 工作树通常不含 Git 忽略的本地文件。缺少凭证、环境配置或本地资源时，主动根据上述线索到 projectRoot 查找任务需要的文件；文件名和存放位置由各项目决定，不限于固定目录或扩展名。先列相关路径与存在/可读状态，不批量读取无关配置，不扫描其他项目或用户主目录。
- 凭证由本地程序读取使用；不得将密钥明文放入提示词、工具输出、日志、最终报告、Git 或网页。检查时仅报告路径及存在/可读状态，禁止用 cat、调试输出或整份配置转储来展示秘密。
- ${readOnly ? '只读任务发现缺失文件后，只报告来源和读取方式；不得创建凭证桥接。' : '优先使用现有脚本支持的配置路径或环境变量指向所需本地文件；若脚本仅按工作区相对路径加载，可在 workspaceRoot 内为必需的单个文件建立符号链接，先确认目标被 Git 忽略且不覆盖已有文件。来源只读，链接不得用于写入；需要修改的普通资源在工作区内独立生成。不复制凭证、不链接整个 .secrets、主项目目录或用户主目录。'}
- 经上述检查确认必要文件确实不存在、不可读或现有权限无法访问时，才通过 workbench_ask_user 说明已查的路径和状态并询问；不要因工作区缺文件就要求用户重新提供已有凭证。遵守现有工具权限，不扩大沙箱或原任务授权。`;
}
// Shared by all turns, including chat investigations and resumed batch validation.
export const verificationInstructions = `低内存验证规则（仅在任务已授权的检查范围内适用）：
- 先核对变更、输入规模和可用内存。验证按授权范围从最小可行检查开始，先估算成本，按证据扩测。大型检查逐项串行，限制 worker 数，及时关闭浏览器、释放模型和缓存。优先复用同版本的有效产物，避免重复构建。不得缩减要求的覆盖范围或用抽样代替完整校验。
- 验证大文件字节一致性先比大小，再逐个流式计算 SHA-256 与可信基准比对，已有同版本清单哈希可直接作基准。Git 固定成果优先用 git hash-object --no-filters 与 git rev-parse <提交>:<路径> 比较 blob ID。哈希不替代格式、语义和运行行为检查。避免整批 readFile、execFileSync 缓冲大输出或无界 Promise.all。
- 大对象先核对字段来源，按数据契约分层比较。运行时新增或派生字段（如地形高程）与对应来源单独核验，不直接忽略。已在内存的适量数据可用 node:util 的 isDeepStrictEqual 返回布尔值，超大数组逐段核对。禁止对大对象直接 assert.deepEqual、assert.deepStrictEqual、整份序列化或生成全文差异。失败仅报字段路径、数量、哈希和少量截断样例，在生成差异前限制输出。
- 若出现内存不足、进程被杀或差异异常膨胀，先查资源和退出原因，改用更小批次或流式算法再验证；不原样重跑、不靠增大堆上限硬跑。未完成项如实报告。`;
export const executionInstructions = `执行与诊断规则：
- 对当前授权目标负责，持续行动直到完成本阶段可完成的验收项。结束前逐项对照目标和证据，若还有可执行的下一步，现在就做。遇到故障主动核对现有工具、环境、日志及替代路径，不把常规决定交给用户。只有证据表明可行路径已耗尽才返回失败。不要仅提交计划或建议用户重试。
- 严格区分本地检查与 Backend 发布后的检查。未发布的新版本不能用旧站点的 HTTP 响应判失败。Backend 负责的构建、发布、验证写入 remaining，按本轮范围完成本地部分后交给 Backend；不能宣称未完成的线上检查已通过。用户要求且配方缺失的验证须明确报告，不得跳过必需检查。
- 测试失败、浏览器等待超时、构建错误、依赖缺失、资源加载缓慢属于需要自行定位的问题。先保留日志并继续调查、修复和复测；不要把它们直接当作用户阻塞，也不要只加长超时或反复运行同一条失败命令。
- 浏览器加载问题应区分请求地址与响应、下载、解压/解码、建模、缓存、渲染及实际完成条件，记录进度与耗时。确认数据是否真正来自本地；使用稳定静态构建排除 HMR/并行构建干扰。不可通过禁用真实渲染、篡改页面状态或跳过必要验收制造成功。
- 根据证据选择下一项诊断，不重复已完成的开发、测试或资源生成。用户中断、取消或撤销授权时立即遵循工作台控制。
- 只有确实缺少用户提供的信息、凭证、授权或外部资源时，调用 workbench_ask_user，通过 Ticket 提出具体必要问题并等待答复。说明已确认的原因、已尝试的措施和用户需要提供什么；测试超时、需要继续排查、是否重试不是用户问题。避免常规审批。
- BLOCKED 仅由工作台在等待用户答复或无法确认执行已停止时设置。不要用最终 BLOCKED 报告代替提问或诊断。
- 经实际诊断仍无法完成时，可返回 FAILED，diagnostics 中必须列出观察到的证据、采取的措施、结果以及尚未解决的具体原因。没有根因时明确写未知，不把猜测当结论。未完成验收不得声称 COMPLETED；未运行测试明确标为 NOT_RUN。
- summary 首句会用作 Git 提交标题。用简洁中文概括实际改动和效果，返工时只写本轮增量，首句不列文件清单。不要以任务编号、完成状态、测试统计开头，勿包含凭据、个人信息或本机路径。
最终严格输出 JSON：outcome(COMPLETED/BLOCKED/FAILED)、summary、tests([{command,result(PASSED/FAILED/NOT_RUN),details}])、remaining(string[])、diagnostics(string[])。diagnostics 保存实际诊断证据与结果；正常完成时可为空数组。当前 Action 附带验证策略时，还须按策略填写 coverage，不得将未运行的可选测试写成已通过。`;
export function diagnosticPrompt(round: number, report: ExecutionReport, recent = '') {
  return `第 ${round} 轮继续诊断。上一轮未完成任务，需要继续诊断或复核失败结论，不应仅因测试失败或超时而停止。保持当前任务、工作区、授权及现有修改。先核对上一轮证据，定位尚未解决的具体环节，再采取不同且有依据的措施；不要重做已完成内容或仅重复同一失败操作。确实需要用户提供必要内容时调用 workbench_ask_user。若已充分诊断而仍无法完成，返回带 diagnostics 证据的 FAILED。\n先查明前一轮实际生效的操作，禁止重复提交、推送、付费请求等不可安全重放的操作。复用已通过且输入未变的检查，避免重复生成资源、构建和全量回归。近期证据：${recent}。上一轮报告：${promptExcerpt(JSON.stringify(report), 16000)}`;
}

// Keep attempts in the raw run output and diagnostics. Only an identical command
// that actually passed later in the same validation supersedes its earlier failure.
export function batchChecks(report: ExecutionReport, required: string[] = []): ExecutionReport {
  const passed = new Set<string>();
  const diagnostics = [...report.diagnostics];
  const tests = report.tests
    .slice()
    .reverse()
    .filter((test) => {
      const cmd = test.command.trim();
      if (test.result === 'PASSED' && cmd) passed.add(cmd);
      if (test.result === 'FAILED' && passed.has(cmd)) {
        diagnostics.push('同一检查重跑已通过，保留早先失败记录：' + JSON.stringify(test));
        return false;
      }
      return true;
    })
    .reverse();
  const missing = required.filter((cmd) => !passed.has(cmd.trim()));
  if (missing.length && report.outcome === 'COMPLETED') {
    return {
      ...report,
      tests,
      diagnostics: [...diagnostics, ...missing],
      outcome: 'FAILED',
      summary: '补验缺少原检查的通过记录',
    };
  }
  return { ...report, tests, diagnostics };
}

// Different commands cannot be matched by substring or inferred from free text.
// Require a separate evidence review with a concrete mapping for every failure.
export function reviewTicketChecks(
  previous: ExecutionReport,
  report: ExecutionReport,
  raw: unknown,
  scope: TestScope,
): ExecutionReport {
  if (report.outcome !== 'COMPLETED') return report;
  const parsed = evidenceSchema.safeParse(raw);
  const passed = new Set(
    report.tests
      .filter((t) => t.result === 'PASSED' && t.details.trim())
      .map((t) => t.command.trim())
      .filter(Boolean),
  );
  const diagnostics = [...report.diagnostics];
  const missing: string[] = [];
  for (const test of previous.tests.filter((t) => t.result === 'FAILED')) {
    const command = test.command.trim();
    const proof =
      parsed.success && parsed.data.rechecks.find((r) => r.failedCommand.trim() === command);
    if (command && passed.has(command)) diagnostics.push('原检查复测通过：' + JSON.stringify(test));
    else if (
      scope !== 'FULL' &&
      command &&
      proof &&
      proof.reason.trim() &&
      proof.passedCommands.length &&
      proof.passedCommands.every((c) => passed.has(c.trim()))
    )
      diagnostics.push('拆分复测：' + JSON.stringify({ test, proof }));
    else missing.push('缺少对应复测证据：' + command);
  }
  if (missing.length)
    return {
      ...report,
      outcome: 'FAILED',
      summary: '未能核实原失败项的复测结果',
      diagnostics: [...diagnostics, ...missing],
    };
  return { ...report, diagnostics };
}
