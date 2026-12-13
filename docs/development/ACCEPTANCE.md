# 首版验收记录

日期：2026-12-07。规格基线：SPEC 1.1。平台：Linux / Node.js 24.19.0 / pnpm 12.26.0 / Codex CLI 0.174.0。

后续更新（2026-12-08，SPEC 1.2）：Assistant 改为只提议简短草稿，由用户点击“创建 Ticket”或“创建 Ticket 并授权开发”直接程序创建，替代下文初版的自然语言自动创建路径。该次更新的 31 项单元 / 集成测试、4 项浏览器测试通过；真实模型记录验证点击前无 Ticket、点击创建不调用 Assistant、随后 Monitor / Developer 正常执行。设计见 [Ticket 草稿流程](../architecture/TICKET-DRAFT-FLOW.md)。下面保留最初阶段验收记录。

## Ticket 资源回收（2026-12-09）

- 已验收的固定成果确为默认分支祖先后，Scheduler 可在空闲时自动回收可清理资源；默认开启，旧部署产物在部署结束后保留 7 天，可在项目设置调整为 1–365 天或关闭自动回收。手动检查使用持久化请求；与开发、部署、维护和验收登记互斥，不调用模型、不主动中断任务。
- 保留当前部署与最近可回退版本、未验收 Ticket、可恢复任务引用、验收后修改、独立暂存数据、本地忽略数据、运行进程引用及仍在原地址提供的旧部署。未知部署版本、路径重定向、挂载点、子模块、Git 锁等情况保留并说明原因。Squash / cherry-pick 无祖先关系时不推测已合并。旧 DONE 缺少固定验收记录时保留，不追溯伪造验收。
- 移除 Git Worktree 后保留全部成果 ref / 分支和历史行，Ticket / 关联 Action 的历史 Diff 从固定 commit 读取。清理旧构建产物后保留部署记录、日志、配置、冻结脚本与版本标识；前后端均拒绝恢复已清理产物及直接部署已回收工作区。状态覆盖进行中、完成、失败和缺失，重启核验实际目录与 Git 登记；单项目仓库不可访问不阻止整个工作台恢复。
- `pnpm build`、132 项单元 / 集成测试通过；包含 14 项真实 Git / 文件系统 / SQLite 回收专项。24 项完整浏览器回归通过，新增验收 → 合并 → 保留后续修改 → 回收 → 查看 Git Diff → 调整保留策略流程；补充页面提示后再次通过该浏览器专项。服务更新前确认无活动 Run、写入或回收占用，备份为 `data/backups/before-resource-cleanup-release-20261209T1509.db`，应用迁移 0007 / 0008。
- HTTPS 项目设置、Ticket 资源状态与新 API 的实际验证保存在 `artifacts/resource-cleanup-live-verification.json`；只读验证所有原登记工作区 / 部署目录仍存在，现有旧 Ticket 因缺少固定验收记录而保留。验证脚本为 `scripts/verify-resource-cleanup.mjs`，没有发送生产聊天、创建生产 Ticket 或替用户验收 / 合并。

## 验收自动合入与历史成果补合（2026-12-10）

- 新验收将固定成果合入项目默认分支后才标记 DONE。保留成果分支、验收证据与独立合入记录；主分支工作区有未提交修改时保留现场，不自动 stash、提交或覆盖。支持默认分支在其他工作区检出，以及尚未检出的情况。
- 分叉成果先通过独立维护任务同步最新主分支、解决冲突、运行测试并按项目要求重新部署，生成新的待验收成果。原工作区、暂存与未跟踪修改及旧验收记录保留。已合入但未包含后来主分支提交的较旧成果，也有重新同步和验证入口。
- Ticket 可查看后续修改差异并绑定预览快照，排队期间修改变化时拒绝收集；新修改在新工作区重新验证。主分支未提交修改同样提供预览与显式维护任务，执行前检查快照和分支。旧 DONE 缺固定成果时可恢复并重新验证，不伪造历史验收。
- 项目设置列出历史未合入或无法确认的成果，支持选中多项补合；分叉项转入同步验证。补合保留原验收时间，并单独记录合入前后提交、状态和错误。中途重启按实际 Git 状态恢复；已完成 Git 合入后不会重复制造合并。
- 新部署在构建前及发布前核对成果包含最新默认分支；拒绝旧成果覆盖现有站点。显式历史产物恢复保留原有回滚流程。验证通过的新成果取代 DONE 当前成果时返回 REVIEW，不把新修改沿用为已验收。
- 回收与合入共享项目写入互斥，保护排队重新验证任务尚未冻结的源工作区；有固定成果和明确补合证据的历史资源可按原规则回收。
- `pnpm test`：150 项通过。`pnpm test:e2e`：28 项完整浏览器回归通过。手机差异预览调整后，额外 4 项专项回归通过，包含文本对比度不低于 4.5:1。`pnpm build`（含类型检查）及最后前端构建通过。专项覆盖真实 Git、文件系统、SQLite 重开、HTTP 发布、冲突继续处理、陈旧部署拒绝及后续修改保留；模型使用可控 TestRuntime，不声称运行了真实模型验证。
- 已更新常驻 `dev-workbench.service`。重启前确认无活动 Run、项目写入占用或待执行验收；数据库备份为 `/home/ubuntu/dev-workbench/data/backups/before-acceptance-mainline-20261210T033802Z.db`，源码备份为 `artifacts/change-backups/acceptance-mainline-20261210/source-before.tgz`。应用迁移 0009–0011，新增 ticket_integrations 及 Action 准备/预览上下文列。
- 实际 HTTPS 只读核验于 2026-12-10T03:39:34.035Z 通过：两个真实项目的新 API、Ticket 验收区和项目设置面板可用，手机无横向溢出，无页面错误；真实项目主分支 HEAD 与升级前一致。未创建测试生产 Ticket，未替用户补合历史项目。复核脚本 `scripts/verify-mainline.mjs`；证据及截图位于 `artifacts/acceptance-mainline-live/`。

## Assistant 发送反馈与请求积压（2026-12-09）

- 真实服务日志：消息 GET 的中位耗时约 0.83 毫秒，最新消息 POST 约 13 毫秒受理，模型约 12.7 秒后完成；不能将界面发送 spinner 等同于请求尚未受理或模型故障。旧浏览器代码每秒固定轮询历史，项目定时 / WebSocket / 操作刷新也未合并，慢请求期间继续发起后续请求。
- 用户指出氢谱比 yunji 更严重后，确认氢谱周期 snapshot JSON 约 3.36 MB，yunji 约 1.66 MB，主要来自重复传输 report.git 和恢复快照。改用 SQLite JSON 投影，周期响应分别约 220 KB / 177 KB；保存的完整数据不变，展开恢复上下文时按需读取。
- 同一真实 HTTPS 页面用 Chromium 模拟 5 秒延迟与 128 KiB/s 下载：旧版 12 秒内发起 12 次消息 GET，最多 10 个消息请求与 3 个 projects 请求并发 pending；新版每类接口最多一个在途请求。证据：`artifacts/chat-pending-network-before.json`、`chat-pending-network-after.json`、`chat-project-payload-comparison.json`。可用 `node scripts/verify-chat-pending.mjs` 只读复核，不发送聊天、不创建生产 Ticket。
- 发送即时清空草稿、乐观展示“正在发送”，受理后独立显示模型等待；不等待项目刷新。失败保留原内容，使用同一个 clientMessageId 重试，不重复启动模型，不清空用户随后编辑的新草稿。GET 在途合并、请求超时、串行轮询、项目切换取消和迟到响应保护均已实现。
- `pnpm build`、118 项单元 / 集成测试、23 项浏览器测试通过。浏览器覆盖慢接口并发上限、离开聊天取消请求、项目切换不串数据、卡住项目刷新时仍能发送与停止回复、失败重试保留新草稿，以及恢复上下文按需完整读取。更新常驻服务前确认无活动 Run 或写入占用，数据库备份为 `data/backups/before-chat-pending-20261209T1433.db`。线上新 snapshot / Run 详情与 HTTPS 页面验证见 `artifacts/chat-pending-live-verification.json`。

## Ticket 验收与 Git 提交登记（2026-12-09）

- 验收显式绑定 resultId / commit / deploymentId，项目调度器串行登记可见验收分支，成功后原子保存验收完成及 DONE。保留验收身份、时间、依赖版本及验收时未验收上游；工作区后续修改、暂存区、HEAD 和主分支保持原样。
- 真实 Git / SQLite 测试覆盖独立 Ticket 修改同一文件、下游先验收、传递依赖、上游返工、重复点击、分支冲突重试、Git 登记成功后重开磁盘数据库恢复、项目写入互斥和停用 Developer 后验收。历史 DONE 明确显示未登记，不追溯创建提交。
- `pnpm build` 通过；`pnpm test` 112 项通过；`pnpm test:e2e` 18 项通过。浏览器覆盖失败重试、下游先验收、刷新保留、上游后续验收及手机无横向溢出。使用可控 Runtime，Git 和数据库操作为真实执行。
- 更新常驻服务前确认无写入占用或活动 Run，并备份数据库至 `data/backups/before-ticket-acceptance-20261209T1205.db`。HTTPS 实际 Ticket 页面、新验收 API 和静态资源均为 200；桌面与手机验证无控制台错误。线上验证只读，没有替用户验收现有 Ticket。结果见 `artifacts/ticket-acceptance-live-verification.json`。

## 批量 Ticket 与依赖（2026-12-08，SPEC 1.5）

- Assistant 新增 `workbench_propose_tickets`，每条回复支持最多 20 项草稿及组内 / 既有 Ticket 引用。用户点击“创建全部 Ticket”或“创建全部 Ticket 并授权开发”后直接程序创建，全部 Ticket / 依赖 / 草稿消费同一事务保存；点击前无正式 Ticket、Monitor 或开发 Job。重试不复制、不提升授权，修订草稿使旧按钮失效。
- 同项目研发依赖支持多前置与多后续，拒绝跨项目、自依赖、循环及交互 Ticket。开发前可在详情修改依赖并重新分析，开始后拓扑固定。上游进入 REVIEW / DONE 且固定源码成果就绪后放行；无需逐项人工验收，不隐式授权下游。等待不占写入位，不阻塞无关任务；失败、取消、返工保留等待与原因。
- 新增内部 Git 成果快照，使用独立 index 保留原 HEAD / index / 未提交文件；下游基于固定 commit 集成全部上游。真实 Git 测试验证 A → B → C、多独立上游、未提交文件传递、冲突未解决拒绝完成、同 Job 诊断后合并复测。上游返工标记过期，明确修订下游时新建工作区，原成果与工作区保留。未验证修改不会被覆盖。
- 部署关联确切 resultId 及传递输入，最终 B 部署可分别验收 A / B，逐项点击，不自动验收祖先。真实 HTTP 测试验证版本标识及旧部署 ID 拒绝。历史产物恢复保留原成果版本，旧部署仅在源码快照匹配时补关联。旧任务的部署专用 Run 不会遮蔽原有成功开发快照；缺失旧工作区不阻塞其他任务。
- 验证：类型检查与生产构建通过；88 项完整单元 / 集成回归通过，随后补充旧部署 Run 兼容用例，最终 12 项依赖专项通过（总覆盖 89 项）；14 项浏览器回归通过，覆盖普通 / 授权批量创建、点击前无 Ticket、刷新持久化、先授权下游仍等待、上游成功自动放行及手机布局。
- 真实 Codex 冒烟在独立临时仓库 / 数据库中执行：一次生成 Add triple / Add quadruple 两份关联草稿，程序走授权点击处理器后依次分析开发；下游实际使用上游 triple(n)，独立执行确认 triple(3)=9、quadruple(3)=12，实际 npm test 通过，主仓库干净。已停止该测试 Runtime 并删除临时仓库 / 数据库；代码、报告与执行结果保留在 `artifacts/ticket-dependencies-real-verification.json`。
- 本机服务已更新，迁移 0005，备份 `data/backups/before-ticket-dependencies-20261208T151934Z.db`。部署前无运行 Job、写入占用或运行中聊天。实际 HTTPS 新依赖 API / 页面、Runtime 自动启动、API / WebSocket、手机布局及无页面异常验证通过；没有向生产项目注入测试消息或 Ticket，没有修改云际源码或发布站点。证据：`artifacts/ticket-dependencies-live-verification.json`，截图位于 `artifacts/browser/ticket-batch-*.png`、`ticket-dependencies-*-mobile.png`。

## Markdown 渲染修复（2026-12-08）

- 原渲染器只支持基础 Markdown，未启用 GFM，导致表格显示为文本。聊天、Ticket 草稿 / 讨论 / 预览、方案、报告、知识和执行回复现复用统一组件，支持表格及列对齐、任务列表、删除线和自动链接；保留代码块及默认 HTML / URL 安全处理。
- 表格使用独立可聚焦滚动容器，补充表头、边框和隔行样式；手机横向滚动表格，不撑宽页面。任务列表使用只读复选框。
- `pnpm typecheck`、Web 生产构建、12 项浏览器回归通过。新增用例覆盖聊天、Ticket 讨论和执行回复的实际表格元素，任务状态、对齐、代码块和手机滚动。
- 已更新本机前端，无需重启 Backend / Runtime。实际 HTTPS 旧对话中的表格已正确解析；桌面 / 手机无横向页面溢出、无页面异常，HTTPS / API / WebSocket 验证通过。证据：`artifacts/markdown-verification.json`、`artifacts/browser/markdown-desktop.png`、`markdown-mobile.png`、`markdown-live-mobile.png`。未修改生产消息、Ticket 或授权。

## 自动本地部署闭环（2026-12-08，SPEC 1.4）

- 已实现按项目配置的构建、部署、验证与可选回退；项目默认 AUTO，无运行环境的文档 / 库项目显式选 NONE。配置和脚本从主仓库登记位置读取并冻结，源码来自 Ticket Workspace，支持未提交修改。部署未验证成功时不能进入 REVIEW，验收完成时再次校验实际版本。
- 部署配置维护通过 Assistant 聊天创建 MAINTENANCE Action，无需研发 Ticket / Plan 或额外审批。`deployAfterTicketId` 支持同一维护 Action 修改配置后程序部署已有 Ticket；纯重新部署不调用模型。聊天中的 Action ID 提供详情入口。服务项目可接入自己的命令，真实服务 / 容器项目尚未逐一接入验收。
- 阶段、日志、配置 / 源码版本、进程身份与停止证明持久化；构建中断核验后恢复，发布中断先验证站点，避免重复副作用。支持取消、暂停、配置时限、失败回退、部署阶段重试；未知进程状态保留占用。发布后无法确认旧版本仍有效时清除当前部署指针，防止旧页面误标可验收。
- 已实现历史产物直接恢复，复用保存的产物和冻结脚本 / 配置，跳过构建和模型调用，新记录关联 restoredFromId。Ticket 显示固定地址的当前版本，验收链接附带部署 ID 查询参数。产物、冻结配置与日志保存在 artifacts/deployments/，不在 Runtime Turn 结束时停止站点。
- `pnpm test` 76 项通过（新增 12 项部署测试）；`pnpm build` 含类型检查通过；11 项浏览器测试通过，覆盖自动部署、实际 HTTP 版本核对、未就绪拒绝验收、原成果重新部署、日志与手机布局。新增测试使用真实进程 / HTTP / Git 和可控模型。
- 真实聊天维护 Action `dd8466bd-68b1-4f5e-ab60-c048658091a2` 为云际创建 `.workbench/deploy.json` 并复制静态发布模板，关联 T-ADC7BD1F。首次构建因默认离线缓存缺失失败，原 Job 自动追加诊断；Agent 将 `assets:pull` 加到部署构建命令之前，检查锁定资源下载与离线复用后由 Backend 继续。临时 npm prebuild 改动已撤回，最终游戏源码无新增修改。
- 自动部署 `510540ed-df39-46f6-8371-8f8e71061f4e` READY：实际 HTTPS 页面与 73 个资源哈希验证通过。随后程序维护 Action `cae872e8-932c-4620-8dbb-77bd45e9ab4b` 恢复该产物为 `7f88b2cd-9243-4a4f-a3da-eefceaa50aee`；仅 PUBLISHING / VERIFYING，无 BUILDING 或模型 Thread / Turn。真实站点版本标识与记录一致。
- 真实浏览器从 HTTPS 航线界面选择 A319，GLB v2 和云际 KTX2 返回 200，外观统计为 yunji-a319 / assetVersion 2；冷环境观察资源和模型准备约 70 秒后按钮启用，通过正常点击启动航班，playing=true。无页面 / 请求错误；存在 SwiftShader 性能警告。使用项目既有 OSS 版本化数据源，未通过禁用渲染、修改页面状态或跳过加载条件制造通过。该检查验证部署后的可访问与启动，不代替用户最终验收。
- 本机服务已更新。数据库迁移：0002–0004。备份：`data/backups/before-local-deploy-20261208T112433Z.db`、`before-artifact-restore-20261208T114134Z.db`。静态服务仍为既有 pilot-sim-http.service（18082），未新增预览域名，未修改 Caddy 路由。
- 证据：`artifacts/local-deployment-request.json`、`local-deployment-verification.json`、`local-deployment-flight-verification.json`、`local-deployment-flight-diagnostic.json`、`local-deployment-artifact-action.json`，项目维护证据位于云际 `qa/deployment-config/`。线上工作台核验见 `local-deployment-workbench-verification.json`。

## Assistant 慢回复与停止更新（2026-12-08）

- 原对话消息已到后台并启动 Turn，首字延迟 369.7 秒、整轮 399.6 秒；最终正常完成，未发生进程退出。完成时间早于运维重启，不能将本次完成归因于重启。现有日志不能区分模型服务排队、推理或其他上游延迟。重建 Runtime 后同一问题复测 17.2 秒正常完成；保留真实结果，不宣称已修复上游延迟。
- 界面显示等待模型回复 / 正在回复及已等待秒数；空正文超过一分钟提示等待较长，提供停止回复入口。停止只作用于当前 Conversation 的 Assistant Turn，启动期也可提交停止意图；等待 Turn 终态后释放 busy，保留已生成正文，允许下一条消息。不重启整个项目 Runtime、不停止并行 Developer、不因模型静默自动重发业务工具。
- `pnpm test` 64 项、`pnpm test:e2e` 10 项及 `pnpm build` 通过。新增验证重复停止幂等、确认前禁止新消息、启动时中断、Conversation 边界、Developer 并行不受影响；浏览器验证长等待提示、停止及再次发送。停止流程使用可控 Runtime；真实模型复测验证正常聊天响应。
- 已部署本机服务，备份 `data/backups/before-chat-interruption-20261208T081251Z.db`。HTTPS / API / WebSocket 与新前端控件已验证。证据：`artifacts/assistant-delay-verification.json`、`assistant-chat-ui-verification.json`。

## Runtime 自动恢复更新（2026-12-08）

- 修复 Runtime 对象仍在内存、实际进程已消失时的假 RUNNING：约每 5 秒核对 PID / 进程启动标识，并让挂起 RPC / Turn 结束。异常实例退役，清理后退避启动替换实例；旧实例迟到的退出通知不影响新实例。健康任务不会因日志静默或运行时间长被终止。
- 自动恢复已授权 Ticket，保留同一 Job、授权、Worktree、已有修改及 Thread，新 Run 引用上一 Run。停止证明、工作区快照和恢复次数保存在 Run.resumeContext，Backend 重启后继续处理。每个 Job 最多自动续跑 3 次；未知停止状态、HEAD / 快照变化、必要待答复问题等保留 BLOCKED，写入 Action 不自动续跑。用户暂停、取消及授权撤销仍有效。
- `pnpm test` 61 项通过；新增覆盖退出回调丢失、真实协议子进程消失、已有文件保留、快照变化、次数限制、用户中断、SQLite 重开及启动时清理已知进程后自动续跑。`pnpm build`（含类型检查）通过；9 项浏览器测试通过。
- 已部署本机服务。修复前数据库备份：`data/backups/before-automatic-recovery-20261208T072007Z.db`。遗留假运行任务经相同恢复方法核验并保存待恢复标记，新 Backend 自动续跑，无需用户点击恢复。
- 真实 T-ADC7BD1F：旧 Runtime PID 4052437 已不存在且无残余进程组成员；新 Runtime PID 4142829 的进程身份验证通过，新 Run `7a22dd6c-66d9-4457-abce-0e8e6940cb81` 沿用原 Thread，07:21 UTC 开始实际执行命令、检查已有修改和诊断脚本。此处验证恢复执行，不代表 A319 功能已经完成或验收。
- HTTPS 页面 / API / WebSocket 验证通过；Ticket 时间线包含自动恢复事件。证据：`artifacts/automatic-recovery-before.json`、`automatic-recovery-reconciliation.json`、`automatic-recovery-verification.json`、`automatic-recovery-browser-verification.json`。未新增数据库迁移。

## 浏览器时区显示更新（2026-12-08）

- 所有可见日期与时间统一由 Web 端解析浏览器时区并格式化，采用 24 小时制；聊天、Ticket 列表 / 讨论、执行记录、日志、时间线和租约时间均复用同一格式化模块，页脚显示浏览器时区。
- Backend 时间戳及机器可读 ISO datetime 保留原值。测试在上海、洛杉矶、加德满都浏览器环境验证跨日期及非整小时偏移；兼容浏览器返回的 IANA 时区别名。
- `pnpm typecheck`、Web 生产构建通过；9 项浏览器测试通过。线上 HTTPS 已验证三种浏览器时区的实际显示及页面无异常，证据：`artifacts/browser-timezone-verification.json`。

## 停止条件与继续诊断更新（2026-12-08）

- 普通测试失败、等待超时、构建与依赖错误先由 Agent 定位、修复、复测。明确要求区分请求、解码、建模、缓存、渲染及完成条件，禁止伪造页面状态或禁用真实渲染来制造验收成功。
- Backend 对没有当前待答复问题的 BLOCKED 报告及初次 FAILED 报告追加诊断；后续 FAILED 需附 diagnostics。最多两轮协调器追加，仍无有效结果则记录 FAILED，不无限重新派发。这不限制单轮内 Agent 的排查次数或运行时长。
- 在同一授权、Job、Worktree 与 Thread 中继续；每轮独立 Run / Turn，前轮标记 CONTINUED。验证已有文件保留、上一轮失败测试不丢失、锁和项目写入占用转移至当前 Run，未重新授权或新建 Job。
- 验证诊断期间可取消，原工作区保留；必要问题通过原 Ticket 提问，等待期间持有写入占用，答复后继续。只读 Action 也可通过关联 Ticket 提问；未答复的问题不能用“恢复任务”绕过。已结束 Turn 的持久化待答复问题仍保留 BLOCKED。
- 不能确认后台执行已停止时不追加诊断并保留占用；进程异常与重启不走自动重放。无效 BLOCKED 达到纠正上限后明确 FAILED；有证据的最终失败不会自动重新入队。
- 当前 `pnpm test` 51 项通过，`pnpm build`（含类型检查）通过，`pnpm test:e2e` 6 项通过。新增流程使用可控 Runtime 验证，尚未用真实模型完成 A319 场景加载问题的定位或视觉验收。
- 界面包含继续诊断事件、前轮报告与 diagnostics 记录；截图：`artifacts/browser/diagnostic-continuation.png`。旧报告兼容，无需数据库迁移。

## 执行历史与日志更新（2026-12-08）

- Ticket 执行记录和时间线改为独立历史接口；已验证 105 个旧 Run 被项目最近 100 条窗口挤出后仍完整可查，关联 Job / Run 事件、交互 Ticket 的来源 Action 也可查询，不混入其他 Ticket / 项目。
- 日志使用持久化追加顺序游标分页；验证同毫秒、不同 Run 交错、补写较早时间、空轮询后追加、SQLite 关闭重开后继续读取均不漏读或重复。
- 展示命令、输出、文件修改、工具结果、Agent 回复和错误；聚合输出替换流式内容，非零退出码显示失败，缺失完成事件保持“未记录完成”或“已中断”。测试明确显示通过、失败或未运行，结构化最终回复展示摘要。
- 浏览器验证活动日志无需重新展开就更新；模拟一次 503 后保留已读内容并恢复；关闭再展开不重复内容；项目 Snapshot 的 runs / events 为空时仍显示旧 Run 与创建至验收时间线；手机无横向溢出。
- 当前自动化结果：`pnpm test` 43 项通过；`pnpm build`（含类型检查）通过；`pnpm test:e2e` 5 项通过。新增测试使用可控 Runtime，此次不涉及新的真实模型执行压力测试。
- 线上只读验证：HTTPS 页面 / API 返回 200、WebSocket 正常；已有 Ticket 的 4 个 Run、26 条业务时间线、最新 Developer 的 1374 条日志均可读取，增量 14 页与完整原始事件数量一致，手机无横向溢出，无页面异常。验证没有改变 Ticket 状态或授权。记录：`artifacts/execution-history-verification.json`。
- 浏览器截图：`artifacts/browser/ticket-execution-logs.png`、`ticket-execution-logs-mobile.png`、`ticket-complete-timeline.png`。此改动复用现有数据库，无需迁移。

## 阶段结果

| 阶段 | 结果与证据                                                                                                                                                                                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M0   | pnpm workspace、严格 TS、React / Vite / Tailwind、Fastify、Zod、Drizzle SQLite 迁移、错误响应、REST / WebSocket、开发与生产构建均可运行。foundation.test.ts 验证 DB / health / WS。                     |
| M1   | 已有仓库注册、绝对路径 / Commit 校验、Git common directory 去重、项目配置与归档、独立 Runtime 启停。projects.test.ts / api.test.ts 验证。                                                               |
| M2   | 真实 App Server stdio 初始化、Thread 创建与恢复、Turn 输出、动态 Backend 工具、持久化对话。runtime.test.ts 验证协议；真实模型已完成读代码、创建 Ticket / Action。                                       |
| M3   | Monitor JSON 方案、版本、修改意见、当前版本审批、Ticket 直接授权、幂等入队、审批事务与 Outbox。tasks.test.ts / 浏览器审批流程验证。                                                                     |
| M4   | Ticket / Action 项目级队列、优先级、SQLite immediate 事务领取、项目写入占用、只读并行、跨项目独立执行、Outbox 发布与重连 REST。workflow.test.ts 验证。                                                  |
| M5   | Ticket 独立 Worktree / 分支、Action 目标、写锁、Run 历史、流式输出、结构化报告、真实测试结果与 Git Diff（包括未跟踪文件）。真实模型已新增函数和测试，主仓库干净。                                       |
| M6   | 中断确认后放锁、暂停快照、未跟踪文件内容指纹、维护抢占及自动恢复、不可中断保护、PID 身份核验、SQLite 重开恢复、未知执行不自动重发、运行时问题经 Ticket 答复。workflow.test.ts / restart.test.ts 验证。  |
| M7   | Dashboard、Assistant、Ticket / Action 详情、方案审批、队列、日志 / Diff / 测试、Agent / Runtime、知识、设置、响应式布局。Playwright 验证桌面完整流程与手机布局；HTTPS / API / WS 已通过真实浏览器验证。 |

## 自动化检查

- `pnpm typecheck`：通过。
- `pnpm test`：23 项通过，包含真实临时 Git 仓库和磁盘 SQLite；模型执行使用可控 Runtime。
- `pnpm build`：前后端生产构建通过。
- `pnpm test:e2e`：2 项通过。浏览器注册项目、生成方案、批准执行、检查 Diff、查看报告、验收与设置；手机页面无横向溢出。
- `node scripts/verify-preview.mjs`：真实 HTTPS 页面 / API 返回 200，WebSocket 连接建立，Cookie 为 HttpOnly / Secure，无页面 JavaScript 异常。

## SPEC 场景 44–52

| 场景            | 验证方式与结果                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 44 普通项目讨论 | 真实 Codex 回答数学模块问题，Ticket / Action 数量均为 0。                                                                                             |
| 45 只读代码调查 | 真实 Codex 读取 math.js，报告代码位置与计算结果；主仓库无修改。                                                                                       |
| 46 正式需求审批 | 可控 Runtime + 真实 Git + 浏览器：Monitor 方案 → 用户批准 → Worktree 执行 → Diff → 验收。                                                             |
| 47 创建时授权   | 真实 Assistant 调用 Backend 工具创建 AUTHORIZED Ticket，真实 Monitor 与 Developer 完成开发，无额外范围审批。                                          |
| 48 即时维护     | 真实 Assistant 创建只读调查 Action，执行完成；可控 Runtime 另验证写入维护。                                                                           |
| 49 维护排队     | workflow.test.ts：写入执行时另一个写入 Action 保持 PENDING，只读 Action 可完成；原任务结束后执行维护。                                                |
| 50 中断恢复     | 可控 Runtime + 真实 Git：中断响应与终止分离、终止前保留占用、维护写入原 Worktree、记录维护上下文后自动恢复原任务；保留两个 Run。                      |
| 51 多项目并行   | 两个项目的独立 Runtime 同时处于执行状态，互不阻塞。                                                                                                   |
| 52 Backend 重启 | 关闭并重新打开磁盘 SQLite，恢复消息、Thread 和 Queue；执行状态不明的 Job 为 BLOCKED，保留项目写入占用，不重复派发。未完成聊天保留部分输出并标记失败。 |

## 真实模型验证

命令：`pnpm exec tsx scripts/smoke.ts`。

最新完整成功记录：2026-12-07 16:56:41–16:58:03 UTC，保存在 `artifacts/real-smoke.json`。

1. 创建包含 math.js、math.test.js 和 Node 内置测试的临时 Git 仓库。
2. Assistant 读取并回答 `double(3) = 6`，无任务副作用。
3. 用户自然语言要求开发 triple；Assistant 经动态工具创建一次 AUTHORIZED Ticket。
4. Monitor 只读调查并生成 JSON Plan。
5. Backend 自动批准方案、入队，Developer 在独立 Worktree 修改两个文件。
6. 实际运行 `npm test` 与 `git diff --check`；测试通过。Diff 包含 triple，主仓库保持干净。
7. Assistant 经工具创建一次 READ_ONLY Action，最终为 COMPLETED。
8. 关闭临时 Runtime，成功后清理测试仓库，保留验收 JSON。

初次真实冒烟发现宿主机 bwrap 沙箱无法启动，以及“Turn completed 误作任务成功”的问题。已采用显式完整本机访问配置，并增加结构化 outcome / tests / remaining 报告；受阻报告不再进入 REVIEW，回归测试覆盖此行为。

## 首版取舍

- 项目逻辑隔离；不提供操作系统级安全隔离、RBAC 或命令白名单。
- ISOLATED_WRITE 首版创建独立 Worktree，但写入仍按项目串行。
- 为确认停止，中断时会停止整个项目 Runtime；同项目进行中的只读对话或分析可能结束，历史保留，后续操作按需重启。
- 中断、维护抢占和 Backend 重启使用可控 Runtime 与真实 Git / SQLite 验证；尚未进行长时真实模型任务中的随机断电 / 强杀压力测试，也未验证 macOS / Windows。
- 测试结果保留真实工具日志与模型结构化报告；不将未运行的测试标记为通过。验收与代码合并仍由用户决定。
