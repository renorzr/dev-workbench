# 工程设计

依据 SPEC 1.4（1.3 开发协作扩展仍待实现）。单用户、单 Backend 实例；项目按数据库 projectId、独立 App Server 进程、Thread、写入队列和 Worktree 做逻辑隔离。

## 模块与依赖

- shared：Zod 输入 Schema、状态枚举、事件类型，前后端共享。
- database：Drizzle SQLite Schema 和版本化迁移；WAL、外键、busy timeout。数据库事务不得等待模型或 Git。
- core：状态流转、授权、Plan 版本、原子 Job 领取、Workspace Lock、业务事件和 Outbox。
- runtime-adapter：stdio JSON-RPC，初始化、Thread、Turn、服务端请求、通知、超时、进程生命周期。业务层不拼协议。
- server：项目、对话、Ticket、Action REST，项目 Runtime Manager / Scheduler、Git 操作、日志、WebSocket 和 Outbox 发布。
- web：React + Vite + Tailwind；项目优先，默认 Assistant；Ticket 详情、Action、队列、Agent、知识、设置。

依赖方向：web → shared；server → core / database / runtime-adapter；core → shared / database。浏览器不能访问 App Server。

## 数据实体

projects、project_runtime_configs、conversations、messages、agents、agent_threads、tickets、plans、approvals、actions、queue_jobs、agent_runs、workspaces、workspace_locks、execution_events、events、outbox_events。

业务实体使用独立表和 projectId 外键。复杂的方案、Run 报告、恢复快照、交互请求使用 JSON 字段。Job 通过唯一 active target 键防止重复入队；锁通过 workspaceId 唯一约束保证互斥。项目调度器另有持久化项目写入占用，保证不同 Worktree 的写入也串行。

## 状态与时序

SPEC 1.5：消息保存单草稿或完整 ticketDraftBatch；批量按钮在同一事务创建 Ticket、ticket_dependencies 与消费结果，事务后再触发分析。Dependencies 模块校验同项目 DAG、计算就绪和版本过期；Scheduler 只领取授权、依赖、方案输入均满足的任务，等待项不占写入位。Monitor 根据固定上游 commit 校正方案。

ticket_results 用独立 Git index 保存不可变成果及传递输入，内部 ref 保留提交对象，不改上游 HEAD / index 或主分支。下游 Worktree 基于这些成果集成，冲突由当前 Developer 解决并提交当前分支合并，完成前检查输入 Git 祖先。返工升级时保留旧 Workspace 并创建修订 Workspace。deployments.resultId 以实际成果判断覆盖哪些 Ticket；验收逐项校验当前成果和实际部署，不由声明依赖猜测历史版本。API、交互与限制见 SPEC 12.6–12.8、23.4、28.5。

ticket_acceptances 同时保存验收请求队列和验收记录，绑定 Ticket / resultId / commit / deploymentId / 固定输入版本，保存本机用户身份、完成时间及验收时尚未验收的上游。状态为 PENDING → REGISTERING → COMPLETED / FAILED。Scheduler 在领取开发 Job 前处理验收请求；REGISTERING 与 project_write_claims 共同约束项目单写入者，部署阶段重试也检查此占用。登记无需模型调用，不受 Developer 角色开关影响。Git 通过 create-only update-ref 将已有成果提交挂到 `refs/heads/workbench/accepted/<ticketId>/<resultId>`，不操作工作区和主分支。Git 登记验证成功后，验收完成与 Ticket DONE 在同一 SQLite 事务保存；版本变化则失败并保留 Ticket 原状态。失败可重试，同一 Ticket / resultId 唯一，重复请求复用记录。Backend 重启将 REGISTERING 恢复为 PENDING，核对已存在的同 SHA 分支后继续，恢复 Git 成功而数据库尚未完成的情况；不同 SHA 分支不覆盖。历史 DONE 不追溯登记未经确认的提交。默认分支包含情况通过实际 Git 祖先关系读取，无法查询时显示未知。

Ticket：CREATED → ANALYZING → AWAITING_APPROVAL / APPROVED → QUEUED → IN_PROGRESS → REVIEW → DONE。补充信息进入 NEEDS_INFO；修改方案进入 CHANGES_REQUESTED；暂停进入 PAUSED；失败进入 FAILED；不确定进入 BLOCKED。

用户批准或已授权方案自动批准时，同一事务写 Approval、更新 Plan / Ticket、创建 Job、写 Event / Outbox。调度器领取 Job、保存 Run 并取得写入占用后，在事务外准备 Worktree 和启动 Developer。结果落库后发布 Outbox；消费者按持久化状态幂等处理。

Action 不生成 Plan。用户提交即授权，显式指定执行模式和目标 Workspace。写入任务进入同一个项目队列，只读任务可独立执行。Assistant 用 read-only Thread 和 Backend 动态工具提议 Ticket 草稿或创建 Action；Ticket 必须由用户点击创建选项，Backend 直接按已保存的草稿创建，无法绕过业务调度写入。

中断：INTERRUPTING → 请求 Runtime 中断 → 等待 Turn 终态 → 检查后台进程 → 保存 Git / ResumeContext → PAUSED → 释放写入占用。不能确认停止则 BLOCKED 并保留锁。恢复检查 Worktree HEAD 和未提交状态；发生非预期修改时 BLOCKED，由用户确认后再继续。新 Run 引用旧 Run，保留历史，不重新创建 Worktree。

重启与 Runtime 异常：数据库记录进程身份（PID、启动时间、Runtime 实例）；每 5 秒检查真实进程，失效对象使挂起的 RPC / Turn 失败。核验并停止归属明确的旧进程组，Runtime 按 1–30 秒退避重建。已授权 Ticket 在旧进程停止、HEAD 基线与停止快照可核验、无必要待答复问题时自动续跑；沿用 Job、授权、Worktree 与 Thread，追加关联 Run。恢复状态和计数保存在 Run.resumeContext，重启后继续处理，避免重复派发。最多自动续跑 3 次；人工恢复重置计数。无法核验则 BLOCKED 并保留占用；写入 Action 暂不自动续跑。项目暂停、开发角色停用或授权撤销时不自动执行。旧 Runtime 的迟到退出回调不能影响替换实例。

## API、页面与错误

REST 按 SPEC 第 29 节；新增 Ticket respond（运行时问题）、分析重试、Job 优先级、恢复核验。WebSocket /ws 推送数据库业务事件和持久化执行输出；断线后 REST 重新加载。列表有确定排序；所有写入使用 Zod，错误返回 code/message/requestId，不向客户端传凭证。

页面：Dashboard、项目 Assistant、Tickets / Ticket 详情、Actions / Action 详情、Queue、Agents / Runtime、Knowledge、Settings。空状态可直接注册已有仓库；不生成假项目或假执行结果。

默认只监听 127.0.0.1，校验 Host / Origin；远程预览用代理认证和显式允许域名。无需账户、RBAC 或命令白名单。默认 approvalPolicy=never；确实需要用户决定的问题持久化到 Ticket，通过 respond 返回当前有效的服务端请求或在确认停止后创建恢复 Run。

## Ticket 讨论

Ticket 默认采用 Issue 布局，主栏为需求正文和讨论，侧栏为授权、方案、工作区及执行状态。`GET /api/tickets/:id/discussion` 按 Ticket 聚合全部 `ticket.comment` / `ticket.changes_requested` 事件、Plan 各版本和 Developer 终态 Run（含报告与测试结果），返回带作者和时间的统一只读模型。Monitor 分析失败也显示异常回复。该接口独立于 Snapshot 的近期事件窗口，兼容已有历史，无需新增数据表或迁移。

`POST /api/tickets/:id/comments` 只在事务中保存用户评论事件和更新 Ticket 时间，不调用模型、不改变开发授权。修改意见继续通过 `request-changes` 保存并触发 Monitor；Monitor 按 Ticket 读取最近 50 条相关反馈与评论，并在 summary 回应具体修改意见。方案版本保留为 Monitor 回复，Developer 报告以可读正文及测试结果显示。讨论自动刷新，提交失败保留输入。

## 资源回收

ResourceCleanup 由 Scheduler 在没有可执行写入和活动 Run 时调用，默认自动检查间隔为一分钟，手动请求通过 projects.cleanupRequestedAt 持久化。resource_cleanup_claims 与 project_write_claims / 验收登记共同约束项目写入；回收期间禁止领取新 Job，验收登记和部署阶段重试也检查回收占用。不会调用模型或中断现有执行。

工作区记录 resourceStatus（ACTIVE / CLEANING / CLEANED / CLEANUP_FAILED / MISSING）、检查原因、回收时间、固定 resultId 和合并证据。要求 DEVELOPMENT Ticket DONE、当前成果存在完成的验收记录与有效验收 ref，成果提交确为默认分支祖先。使用独立 Git index 比较实际内容树和已保存成果，拒绝未保存工作树、独立暂存数据、单独被忽略的普通文件、子模块、Worktree 锁和运行进程引用。允许回收仍相对 HEAD 未提交但内容已完整保存的 Worktree，保留所有 Git 分支与成果 ref。路径必须位于该项目专用工作区目录并属于同一 Git common-dir，拒绝路径重定向、符号链接和嵌套挂载。Git 整体忽略的目录（包括 qa、dist、node_modules）和已忽略的 *.log、*.tsbuildinfo 文件随 Ticket 工作区一并回收。删除符号链接时保留外部目标。仍有可恢复任务或可用历史部署需要的工作区保留。

部署产物记录独立 artifactStatus / artifactCleanupReason / artifactCleanedAt。仅回收已验收且合并的 Ticket、确认部署进程结束并超过保留期的产物。保留当前部署、其最近可用回退版本及待恢复部署的前一产物；当前版本未确认时保留成功产物。检查排队部署引用、进程 cwd / 参数 / fd / mmap，并读取原验收地址的版本标识，仍提供该版本或无法确认时保留。删除构建产物与旧文件备份，保留部署行、版本标识、配置、冻结脚本、文件清单和日志。历史重部署在 Backend 拒绝已清理产物 / 工作区，前端关闭入口；Ticket 和关联 Action 的历史 Diff 使用 cleanupResultId 与原 baseCommit 从 Git 读取。

Git Worktree 移除使用 Git 自身命令；先保存 CLEANING 与固定成果证据，成功后保存 CLEANED。重启核对 Git 登记和目录，补记已完成的删除；未完成的删除保留剩余内容并标记 CLEANUP_FAILED，Git 登记尚在但目录缺失时标为 MISSING。仍存活的 Git 回收子进程完成前保持占用。文件和 SQLite 之间没有跨系统事务，状态与重启核验用于恢复；不因删除失败伪报清理成功。

## 执行历史与日志

周期 `/api/projects/:id/snapshot` 的 Run 保留状态、输出、报告摘要、测试、诊断和恢复状态，使用 SQLite JSON 投影省略 report.git 与恢复上下文中的 snapshot / startSnapshot / confirmedSnapshot，标记 snapshotDetailsOmitted。内部完整快照与数据库不变；Ticket 专用历史接口继续返回完整 Run，其他页面展开恢复上下文时通过 `/api/runs/:id` 按需读取。避免每次项目刷新重复传输 Git 二进制 Diff 等大字段。

前端相同 URL 的并发 GET 共用一个在途请求，订阅全部释放时取消底层请求；读取超时 15 秒，写入超时 30 秒，不自动重放写入。项目刷新对定时、WebSocket 和操作触发做 single-flight 合并，后台刷新每轮结束后再计时，项目切换取消旧请求并拒绝迟到结果。消息轮询同样串行，活动回复每秒同步，空闲每五秒同步，提交后立即触发同步；慢请求不会继续叠加定时请求。发送消息立即清空输入并显示本地“正在发送”，收到回执或轮询确认后显示模型等待，不等待项目刷新。失败内容保留并可重试；clientMessageId 作为 user message ID 与事务内 conversation.message 回执配对，同 ID、同对话、同内容返回原回复，不重复启动模型，跨对话或改写内容拒绝。此机制也用于 POST 回包丢失但 GET 已确认的情形。

Ticket 的 `/runs` 与 `/timeline` 使用独立历史查询，不依赖 Snapshot 的最近 100 条窗口。关联条件包括 Ticket、其全部 Job / Run，以及交互 Ticket 的 sourceAction。时间线保留关联业务生命周期事件，排除携带 method 的 `run.updated` 输出通知，按时间及持久化写入次序排列；新验收事件保存实际 Ticket 状态，便于显示验收完成。

`GET /api/runs/:id/logs?after=0&limit=200` 返回 `ExecutionLogPage`，使用 SQLite execution_events.rowid 作为追加顺序游标。该表具有独立文本主键且当前不删除日志或重建表；如未来引入历史归档或表重建，需要同时设计游标失效处理。查询始终限定 runId，允许同毫秒、补写较早时间的事件；已有 `/events` 原始接口继续保留。此改动无需数据库迁移。

浏览器展开 Run 执行过程后连续读取分页，活动 Run 每 1.5 秒增量获取；失败保留已读数据并在 3 秒后重试。关闭停止获取，重新展开继续使用已读游标，Run 终态时补读最后事件。Ticket 历史每 2 秒刷新。请求串行并在组件失效后丢弃迟到响应，防止跨 Ticket 混入和重复追加。

执行事件在前端归并为命令、文件修改、工具、回复和错误。itemId 与 turnId 共同标识命令；completed 的 aggregatedOutput 替换流式输出，避免重复；非零退出码显示失败，缺少终态不显示成功。未知协议保留在原始事件中，原始 JSON 仅展开后渲染。Monitor / Developer 的结构化最终回复展示 summary，测试单独区分通过、失败和未运行。

## 技术故障继续诊断

Developer 指令明确要求超时、测试失败、构建或依赖问题先定位并复测。必要用户问题用 `workbench_ask_user` 持久化到 Ticket 并等待；只读 Action 也显式提供该工具。`diagnostics` 使用执行报告 JSON 保存文本证据，旧报告缺失该字段时默认为空数组，无需数据库迁移。

Scheduler 在每轮 Turn 结束并核验后台执行已停止后判断报告：无当前 Run 的未答复问题却报告 BLOCKED，或首次 FAILED、后续无诊断证据的 FAILED，均继续诊断。初次失败有证据也需复核一次。最多追加两轮，最终仍无有效报告则记 FAILED；这不是任务时长限制，也不会把最终 FAILED / BLOCKED 自动重新入队。普通 RPC 失败、进程状态不明仍先停止核验并保留占用；确认属于 Runtime 基础设施故障或 Backend 重启时，走上述持久化自动恢复流程。

继续诊断与首次执行处于同一个活动 Job，不产生新的授权或 Worktree。事务内保存上一轮报告、将其 Run 标为 CONTINUED、插入关联的后续 Run，并转移 Workspace Lock / 项目写入占用的 runId；lease 续期跟随后续 Run。下一轮显式恢复同一 Thread，携带前一轮报告和针对性的排查要求。中断、取消、撤销授权仍作用于当前 Run；每轮保留独立日志、Turn 和报告，界面展示继续诊断事件与诊断证据。

真实待答复问题保持 BLOCKED；仍在执行的用户等待不释放写入占用。若 Turn 已结束而问题仍持久化，保留问题且不启动诊断纠正，保存已确认停止的工作区快照。恢复接口先检查是否已答复，防止绕过必要问题。正常结束与失败报告同样保存停止快照，便于恢复时核对现有修改。

## Runtime 协议基线

本机 codex-cli 0.174.0 已导出实际类型并成功执行 initialize / initialized 握手。使用 thread/start、thread/resume、turn/start、turn/interrupt、item/tool/call、item/*、turn/completed 和 thread/backgroundTerminals/list 等真实方法。动态工具启用 experimentalApi；开发基线记录版本，关联执行 Thread 的通知持久化为执行事件。Turn 中断请求响应不视作停止证明。生成类型通过 pnpm protocol:generate 可复查。

## 测试策略

Vitest：状态机、审批版本 / 幂等、SQLite 领取竞争、项目间并发、锁和恢复、真实临时 Git 仓库 / Worktree / Diff、Fastify 注入和 WebSocket、可控假 App Server 子进程协议。Playwright：真实浏览器项目注册、导航、错误、审批和队列展示。单独真实 Codex 冒烟在临时仓库执行，验证读代码、生成方案、修改代码与报告；不修改用户现有仓库。未实际验证的场景明确记入验收记录。

## Assistant 等待与停止

聊天显示等待模型回复 / 正在回复与耗时，空正文超过一分钟提示等待较长。停止只发送对应 Conversation、Runtime 实例、Thread / Turn 的 interrupt；启动期间先记录中断意图，在 onTurn 时交付。Run 终态前仍保留项目 Assistant busy，重复中断幂等，收到 terminal 后保留已有正文并记 INTERRUPTED，允许下一条消息。不会为停止聊天重启整个项目 Runtime，也不影响并行 Developer。模型静默不作为进程失效证明，不自动重发带业务工具的对话。

## 自动本地部署与配置维护（SPEC 1.4，已实现）

需要部署的项目在原 Ticket Job 内依次执行构建、部署与实际验收地址验证，通过后才进入 REVIEW。项目提供配置和脚本，Backend 直接执行并记录阶段、日志、源码内容版本、配置版本及验收地址。构建来源是 Ticket Worktree，项目级配置从登记的位置读取，部署启动时冻结配置与脚本，保留已有产物以支持恢复和只重试部署。服务独立于 Codex Turn 维护，固定验收地址显示当前 Ticket / Run 版本；不把自动部署视为不同 Ticket 源码已集成。

用户通过 Assistant 聊天发起部署配置或脚本的创建、修改、修复，归为 MAINTENANCE Action。Assistant 读取现状并创建 Action，队列执行者修改明确的目标 Workspace；用户明确提出维护要求即授权，不创建研发 Ticket / Plan，不增加独立审批。同项目开发与部署期间默认排队；进行中的部署不受配置修改影响，后续部署使用新配置。单纯配置维护不隐式重新部署旧 Ticket，明确要求“修改并重新部署 T-xxx”时按顺序执行并验证。必要信息通过 INTERACTION Ticket 交互，聊天反馈真实 Action 入口及结果。

部署实现与项目配置契约见 [LOCAL-DEPLOYMENT.md](../development/LOCAL-DEPLOYMENT.md)。deployments 表保存配置 / 脚本和源码内容哈希、进程身份、阶段及历史产物来源；历史产物恢复跳过重建，源码重部署只执行部署程序。Ticket 验收会再核对实际版本。验收范围见 SPEC 第 52.7–52.8 节和 ACCEPTANCE.md。
