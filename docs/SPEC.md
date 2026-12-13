# AI Development Workbench

# 产品与工程架构规格书

**版本：** 1.5\
**项目性质：** 全新项目，从零开始开发\
**使用场景：** 可信本机环境中的单用户内部工具，优先采用简单、可维护的实现。\
**目标：** 构建一个以 Codex 为执行引擎、以项目 Agent 为交互入口、以 Ticket 为研发任务载体的本地 AI 开发工作台。

**1.3 新增设计状态：** 非阻塞提问、开发中主动修正及输入投递回执属于待实现能力，详见第 24.1–24.5、28.4、35 节及第 52.1–52.6 节验收场景。当前代码只有阻塞式提问与答复，尚未实现这些新增协作能力；目标设计不表示已经上线。

**1.4 实现状态：** 已接入按项目配置的自动本地部署、部署阶段记录与恢复、实际地址版本验证、历史产物恢复，以及聊天发起的配置维护 / 重新部署。部署配置和脚本的创建、修改、修复归为维护 Action，沿用现有授权与排队规则，不增加研发 Ticket 或独立审批。详见第 13.2、23.3、37 节及第 52.7–52.8 节；真实静态项目与可控执行的验证范围见 docs/development/ACCEPTANCE.md，其他项目需接入各自脚本。1.3 开发协作扩展仍为待实现。

**1.5 实现状态：** 已实现批量草稿及点击创建、同项目依赖筛选、固定源码成果传递、多上游集成、返工过期提示和最终部署覆盖验收。详见第 12.6–12.8、23.4、28.5 及第 52.9–52.13 节；真实 Codex 已验证两项依赖开发，自动化另覆盖三项链路、合并冲突、恢复与实际 HTTP 部署。验证范围及证据见 docs/development/ACCEPTANCE.md。1.3 开发协作扩展仍为待实现。

---

# 第一部分：产品定义

## 1. 产品定位

AI Development Workbench 是运行在开发者本地计算机上的 AI 软件研发工作台。

用户通过浏览器访问工作台，与不同项目各自的 Project Assistant 交谈。

用户不需要直接操作 Codex CLI，也不需要手动管理开发任务、Agent 或执行队列。

工作台负责：

- 管理多个独立软件项目。
- 为每个项目维护独立的 Agent 系统。
- 通过自然语言理解用户的开发意图。
- 与用户讨论需求、调查代码、回答技术问题。
- 根据对话生成 Ticket 草稿，由用户点击后创建正式研发 Ticket。
- 分析需求并生成开发方案。
- 在用户授权后调度开发任务。
- 执行即时维护操作。
- 管理任务优先级、执行队列和中断恢复。
- 管理 Git Worktree 和代码变更。
- 展示开发过程、日志、测试结果和 Git Diff。
- 支持开发中提问、继续处理独立工作，以及用户主动向当前 Developer 补充或修正信息。

Codex 是底层 AI 执行引擎，Workbench 是上层的项目管理、Agent 编排、任务调度和交互系统。

## 2. 核心产品原则

### 2.1 用户先与 Agent 交谈，而不是先创建 Ticket

用户进入项目后，默认进入 Project Assistant 的聊天界面。

用户可以：

- 讨论项目。
- 了解项目代码。
- 询问技术问题。
- 分析 Bug。
- 探讨实现方案。
- 创建研发需求。
- 要求执行即时维护操作。

只有真正需要正式研发管理的需求才创建 Ticket。

普通问答、代码调查、临时操作不应该被强制转换成 Ticket。

### 2.2 Ticket 不是所有操作的统一入口

系统有两类任务：

- Ticket：正式研发需求，需要分析、方案、审批、开发和验收。
- Action：一次性调查、维护或命令操作，不一定需要正式开发方案。

两者可以统一进入执行调度系统，但保留不同的业务生命周期。

### 2.3 Agent 职责分离

- Assistant 负责理解用户和组织任务。
- Monitor 负责分析需求和生成方案。
- Developer 负责实际执行和修改代码。
- Backend 负责状态、权限、审批和调度。

不能让 Assistant 既负责理解需求，又绕过调度系统直接修改项目。

### 2.4 项目逻辑隔离

每个项目拥有自己的 Agent Suite、Runtime、Queue、Scheduler 和执行环境。

隔离指业务数据、Thread、队列和工作目录按项目分别管理。不要求容器、独立操作系统用户、独立凭证或禁止跨项目读取的文件系统沙箱。

每次调度 Ticket 或 Action（包括恢复执行）时，明确提供主项目目录 `projectRoot` 和任务工作目录 `workspaceRoot`。独立 Ticket / Action 仅在 workspaceRoot 修改源码、部署配置及脚本、安装依赖、测试及生成产物；projectRoot 仅供只读查找必要本地资源，不能通过绝对路径或链接写回。明确选择主工作区的项目级维护仍可按任务授权修改。修改前检查并保留已有变更。Ticket 源码及固定上游版本仍以当前独立工作区为准，供成果捕获及验收使用。Agent 根据项目约定和加载脚本自行定位文件，不依赖固定文件名；确认两个位置均无法提供必要资源后才向用户提问。

凭证由本地程序读取，不进入提示词、输出、日志、Git 或网页。写入任务可使用现有配置路径，或在确认 Git 忽略且不覆盖已有文件后，仅为必要的单个文件建立符号链接；不得复制凭证或链接整个秘密目录。只读调查不创建链接或其他文件，两个目录均只读。指向主目录的单文件链接仅用于读取，不得经链接写入。独立 Developer 强制使用 `workspace-write`（项目已配置 read-only 时仍只读），允许网络访问和当前任务工作区、共享 Git 元数据写入，不授予主工作区文件写权限；即使项目配置 danger-full-access，初次与恢复执行都保持此限制。明确的主工作区维护沿用项目设置。此授权限于当前任务，不代表自动合并或推送。

项目之间可以并行运行。

用户答复与恢复：答复以问题 ID 幂等保存为 `ticket.answered` 事件和关联 Run 的 `workbench/userAnswer` 日志，讨论、执行与测试、时间线均展示问题及答复。后续问题不会覆盖此前的答复历史。启动时将旧版已保存答复按原提交时间补入历史。

原 Turn 仍在等待时，答复直接交给它继续执行；原 Turn 已结束时，调度器将已答复的原 Job 自动重新排队，复用工作区、线程和原授权，并把历史答复写入继续执行的提示词。此检查可在重启后继续，重复提交不会重复执行。其他任务正在使用项目时等待其释放；取消、暂停、撤销授权及工作区变更核验仍有效。无法通过恢复核验时显示具体原因，保留答复，不再只提示等待用户答复。

同一项目内，MVP 阶段只允许一个可写执行者。

### 2.5 执行安全优先

同一个 Worktree 在同一时间只能有一个写入者。

只读操作可以并行，默认使用只读工具或 Runtime 的 read-only 配置。

中断开发任务必须确认执行已经停止，不能仅仅发送中断命令就释放资源。

### 2.6 内部工具的简化原则

- Assistant 只生成 Ticket 草稿，用户点击后由程序创建；选择授权创建后即可执行，不要求另外声明文件、命令或风险范围。
- Runtime 默认使用 `approvalPolicy = "never"`，尽量避免逐条命令和文件修改审批。
- 确实需要用户决定时，在 Ticket 中展示问题并接收答复，不建设独立的运行时审批中心。
- 不建设多用户、RBAC、命令白名单和自动风险审核系统。
- 未定事项优先使用保守且简单的规则：项目内写入串行、状态不确定时阻塞、不自动重复执行。
- 保留输入校验、任务状态校验、事务、工作区互斥和基础操作记录，防止误路由、代码覆盖和重复执行。

### 2.7 未定事项的默认设计

- Backend 单实例运行，不建设分布式锁或多节点调度。
- 注册项目时解析仓库真实路径和 Git common directory，同一仓库不重复注册为不同项目，避免绕过项目写入队列。
- 每项目保留一个 Assistant Thread，同一时间只运行一个 Assistant Turn。消息持久化所属 Conversation，切换对话时显式传入对话标识和必要上下文，不创建项目内并行聊天分支。
- 无依赖的 Ticket Worktree 基于创建时记录的默认分支 Commit；有依赖时按第 23.4 节集成已固定的上游成果。不自动带入主工作区未提交修改。Diff 同时覆盖已提交变更、未提交变更和未跟踪文件。
- 中断成功后 Ticket 进入 PAUSED；执行成功后进入 REVIEW，由用户标记 DONE。需要本地部署的项目必须完成构建、部署与实际地址验证后才进入 REVIEW，详见第 23.3 节。进入业务上的最终 FAILED 或有效 BLOCKED 后不自动重新派发；普通技术故障应先在当前活动任务内继续诊断。Runtime 基础设施故障按第 25、40、41 节核验后自动续跑。
- 同一 Ticket 或 Action 最多有一个非终态 Job；重复授权、审批和事件投递不得重复创建执行任务。Job 领取使用短事务，模型和 Git 操作在事务外执行。
- 启动 Turn 前先保存 Run，再记录返回的 Thread / Turn ID；崩溃后无法确定 Turn 是否已启动时先进入 BLOCKED；确认旧进程及子进程已停止、工作区可核验后自动续跑，不能直接重发原操作。

---

# 第二部分：整体架构

## 3. 系统总体架构

系统采用单机 Web 应用架构。

```text
                         Browser
                            |
                            |
                     React Web UI
                            |
                     REST + WebSocket
                            |
                            v
+-------------------------------------------------------+
|                    Workbench Backend                  |
|                                                       |
|  Project Manager                                      |
|  Conversation Manager                                 |
|  Ticket Manager                                       |
|  Action Manager                                       |
|  Approval Manager                                     |
|  Event Manager                                        |
|                                                       |
|  +-----------------------------------------------+    |
|  |             Project Runtime Manager           |    |
|  |                                               |    |
|  |  Project A                                    |    |
|  |  +-----------------------------------------+  |    |
|  |  | Project Assistant                       |  |    |
|  |  | Monitor Agent                           |  |    |
|  |  | Developer Worker                        |  |    |
|  |  | Project Scheduler                        |  |    |
|  |  | Project Queue                            |  |    |
|  |  | Codex Runtime                            |  |    |
|  |  +-----------------------------------------+  |    |
|  |                                               |    |
|  |  Project B                                    |    |
|  |  +-----------------------------------------+  |    |
|  |  | Project Assistant                       |  |    |
|  |  | Monitor Agent                           |  |    |
|  |  | Developer Worker                        |  |    |
|  |  | Project Scheduler                        |  |    |
|  |  | Project Queue                            |  |    |
|  |  | Codex Runtime                            |  |    |
|  |  +-----------------------------------------+  |    |
|  +-----------------------------------------------+    |
|                                                       |
|  Persistence Layer                                    |
|  SQLite + Drizzle ORM                                 |
+-------------------------------------------------------+
                            |
                            v
                  Local Codex App Server
                            |
                            v
                    Project Git Repository
```

说明：

1. Browser 只与 Backend 通信。
2. Backend 管理项目、Agent、任务和执行权限。
3. 每个项目拥有独立的 Project Runtime Manager。
4. 每个项目拥有独立的 Codex App Server Runtime。
5. Codex Runtime 通过本机进程通信运行。
6. Backend 将 Codex 事件转换为稳定的业务事件，再推送到前端。
7. 不向浏览器直接暴露 Codex App Server。

## 4. 技术选型

采用 TypeScript 作为主要开发语言。

| 层次              | 技术                           |
| ----------------- | ------------------------------ |
| Frontend          | React + TypeScript + Vite      |
| UI                | Tailwind CSS                   |
| Backend           | Node.js + TypeScript + Fastify |
| API               | REST                           |
| 实时通信          | WebSocket                      |
| Database          | SQLite                         |
| ORM               | Drizzle ORM                    |
| Schema Validation | Zod                            |
| AI Runtime        | Codex App Server               |
| Git 操作          | Git CLI / simple-git           |
| Package Manager   | pnpm                           |
| Monorepo          | pnpm workspace                 |

技术原则：

- 单体应用，不采用微服务。
- 不引入 Redis、Kafka 等基础设施。
- SQLite 负责持久化业务数据和队列。
- Git CLI 负责 Git Worktree 管理。
- Codex App Server 是唯一的底层 Agent Runtime 接入方式。
- 所有核心模块使用 TypeScript。
- 前后端共享必要的类型和 Schema。

## 5. Monorepo 目录结构

```text
ai-development-workbench/
│
├── apps/
│   ├── web/                         # React 前端
│   │   ├── src/
│   │   │   ├── app/
│   │   │   ├── components/
│   │   │   ├── pages/
│   │   │   ├── features/
│   │   │   │   ├── projects/
│   │   │   │   ├── conversations/
│   │   │   │   ├── tickets/
│   │   │   │   ├── actions/
│   │   │   │   ├── queue/
│   │   │   │   └── agents/
│   │   │   ├── hooks/
│   │   │   └── services/
│   │   └── package.json
│   │
│   └── server/                      # Fastify Backend
│       ├── src/
│       │   ├── app/
│       │   ├── modules/
│       │   │   ├── projects/
│       │   │   ├── conversations/
│       │   │   ├── tickets/
│       │   │   ├── actions/
│       │   │   ├── approvals/
│       │   │   ├── queue/
│       │   │   ├── agents/
│       │   │   ├── runtime/
│       │   │   ├── workspaces/
│       │   │   └── events/
│       │   ├── infrastructure/
│       │   │   ├── database/
│       │   │   ├── codex/
│       │   │   ├── git/
│       │   │   └── process/
│       │   └── index.ts
│       └── package.json
│
├── packages/
│   ├── shared/                      # 公共类型、Schema、常量
│   ├── database/                    # Drizzle Schema 和迁移
│   ├── runtime-adapter/             # Codex Runtime Adapter
│   └── core/                        # 领域模型和业务规则
│
├── data/                            # 本地运行数据
├── runtimes/                        # 项目 Runtime 数据
├── workspaces/                      # Git Worktree
├── logs/
├── artifacts/
│
├── docs/
│   ├── architecture/
│   └── development/
│
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
└── README.md
```

实际项目仓库不放在 Workbench 目录内。

用户可以将任意已有 Git 仓库注册为一个项目。

---

# 第三部分：项目模型与隔离

## 6. Project

Project 是系统的最高级业务隔离单元。

每个 Project 至少包含：

```ts
interface Project {
  id: string;
  name: string;
  description?: string;

  repositoryPath: string;
  defaultBranch: string;

  status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED';

  createdAt: number;
  updatedAt: number;
}
```

`repositoryPath` 是用户已有 Git 仓库的绝对路径。

创建项目时必须验证：

- 路径存在。
- 路径是有效目录。
- 路径是 Git 仓库。
- 当前用户具有访问权限。
- 仓库状态可以被读取。

MVP 不负责自动创建远程 Git 仓库。

## 7. 项目独立 Runtime

每个项目拥有独立 Runtime：

```ts
interface ProjectRuntimeConfig {
  projectId: string;

  assistantEnabled: boolean;
  monitorEnabled: boolean;
  developerEnabled: boolean;

  maxConcurrentDevelopers: 1;

  codexConfig: {
    model?: string;
    reasoningEffort?: string;
    approvalPolicy: 'never';
    sandboxMode: 'read-only' | 'workspace-write' | 'danger-full-access';
  };

  workspaceRoot: string;
}
```

不同项目之间：

- 不共享 Agent Thread。
- 不共享 Queue。
- 不共享 Scheduler。
- 不共享 Developer Worker。
- 不共享工作区。
- 不共享项目知识上下文。

不同项目的 Runtime 可以同时运行。

每个项目的 Runtime 可以独立启动、停止和重启。

上述隔离是逻辑隔离。Runtime 可以复用本机 Codex 登录身份、工具安装和依赖缓存。

Assistant / Monitor 默认使用 read-only，Developer 默认使用 workspace-write；需要完整本机访问时可通过本地配置使用 danger-full-access，无需增加审批流程。共享工具和外部资源不承诺项目级安全隔离。

---

# 第四部分：Agent 系统

## 8. Agent 总体设计

每个项目拥有三个逻辑 Agent：

1. Project Assistant
2. Monitor Agent
3. Developer Worker

它们是不同的职责，不要求分别启动三个独立的操作系统进程。

MVP 推荐每个项目一个 Codex App Server Runtime，在其中管理不同的独立 Thread。

```text
Project Runtime
    |
    +-- Project Assistant Thread
    |
    +-- Monitor Thread
    |
    +-- Developer Threads
          |
          +-- Run 1
          +-- Run 2
          +-- Run 3
```

Assistant 和 Monitor 使用持久化 Thread。

Developer 按开发任务使用独立 Thread；同一任务的诊断或交互恢复可沿用 Thread，各轮仍保留独立 Run / Turn 历史。

Agent 是逻辑角色，Thread 是具体 Codex 会话实例，二者不能混为一个实体。

## 9. Project Assistant

### 9.1 职责

Project Assistant 是用户在项目中的主要交互入口。

负责：

- 与用户自然语言交流。
- 理解用户需求。
- 回答项目相关问题。
- 获取项目上下文。
- 调查项目代码。
- 帮助用户整理需求。
- 整理 Ticket 草稿并展示创建选项。
- 创建 Direct Action。
- 查询任务状态。
- 查询项目队列。
- 发起任务中断或恢复请求。
- 向用户报告执行进度。

### 9.2 意图识别

Assistant 应识别以下四种意图：

| Intent      | 说明                                   |
| ----------- | -------------------------------------- |
| CHAT        | 普通问答、讨论                         |
| INVESTIGATE | 只读调查、代码分析                     |
| TICKET      | 整理正式研发任务草稿，等待用户点击创建 |
| EXECUTE     | 执行一次性维护操作                     |

示例：

| 用户输入                     | Intent              |
| ---------------------------- | ------------------- |
| 这个模块是怎么实现的？       | INVESTIGATE         |
| 这个方案可行吗？             | CHAT / INVESTIGATE  |
| 增加一个数据导出功能         | TICKET              |
| 创建需求，但先不要开发       | TICKET              |
| 直接实现这个功能             | TICKET              |
| 运行一下测试                 | EXECUTE             |
| 修改配置文件                 | EXECUTE             |
| 中断当前任务，先修复这个问题 | EXECUTE + INTERRUPT |

意图判断由模型完成，Backend 校验资源归属、Ticket 授权和任务状态。

### 9.3 Assistant 权限

允许：

- 读取项目资料。
- 查询 Git 状态。
- 查询项目任务。
- 整理 Ticket 草稿并展示创建选项。
- 创建 Action。
- 调用受控只读工具。
- 请求 Monitor 分析。
- 请求 Scheduler 调度。

不允许：

- 绕过 Scheduler 修改项目代码。
- 自行批准正式研发方案。
- 自行操作 Git Worktree。
- 直接调用 Developer 的执行权限。
- 绕过 Backend 直接执行任意系统命令。

Assistant 可以调用 Backend Tool，但 Tool 必须由 Backend 实现，并校验项目归属和操作所需的业务状态。

## 10. Monitor Agent

### 10.1 职责

Monitor Agent 负责正式研发需求的分析和方案生成。

主要工作：

1. 接收 Ticket。
2. 理解需求。
3. 分析项目结构。
4. 检查相关源代码。
5. 评估影响范围。
6. 分析技术风险。
7. 生成 Development Plan。
8. 根据用户意见修改 Plan。
9. 监控 Ticket 状态。
10. 根据执行结果分析问题。

### 10.2 权限

Monitor 默认只读。

允许：

- 阅读源代码。
- 阅读项目知识库。
- 查询 Git 历史。
- 分析依赖和架构。
- 生成 Plan。
- 对比 Plan 版本。
- 提出修改建议。

不允许：

- 修改项目源代码。
- 执行正式开发。
- 批准自己的 Plan。
- 将 Ticket 直接入队。
- 绕过用户授权执行任务。

### 10.3 工作机制

Monitor 是持久化逻辑 Agent，但不需要持续占用模型推理。

它平时空闲，只在收到事件时启动 Turn。

例如：

- TICKET_CREATED
- PLAN_CHANGES_REQUESTED
- TICKET_APPROVED
- DEVELOPER_RUN_COMPLETED
- DEVELOPER_RUN_FAILED

每次 Ticket 分析可以使用独立 Thread，但必须明确传递 Ticket、项目知识和历史决策。

不能假设一个 Thread 自动知道另一个 Thread 未来产生的内容。

## 11. Developer Worker

### 11.1 职责

Developer Worker 是项目内实际执行任务的唯一写入执行者。

负责：

- Ticket 开发。
- Action 执行。
- 修改代码。
- 修改配置。
- 安装依赖。
- 执行测试。
- Git 操作。
- 生成执行报告。
- 提供 Git Diff。

### 11.2 执行原则

- 一个项目 MVP 只有一个 Developer Worker。
- 同一项目内写入任务串行执行。
- 每个正式 Ticket 使用独立 Git Worktree。
- 每个开发任务使用独立 Developer Thread；同一任务的继续诊断可复用 Thread，每轮保留独立 Run 和 Turn。
- 执行结果保留 Run 历史。
- 不自动合并主分支。
- 不擅自扩大需求范围。
- 不擅自批准自己的开发方案。

测试失败、浏览器等待超时、构建错误、依赖缺失及资源加载缓慢，应先由 Developer 收集证据、定位、修复并复测，不直接转交用户决定是否继续。浏览器加载诊断须区分资源请求、解压/解码、建模、缓存、渲染与实际完成条件，避免开发服务重载及并行构建干扰；不得通过禁用真实渲染或改写页面状态制造验收成功。

只有确实缺少用户提供的信息、凭证、授权或外部资源时才通过 Ticket 提问。能继续独立工作时使用非阻塞提问，保持执行；真正遇到答案依赖时才等待。用户也可主动向当前 Developer 发送补充或修正，详见第 24.1–24.5 节。不得把普通测试失败包装成常规审批。

当前 Ticket 内的修正沿用已有开发授权，不重新审批或创建第二个写入任务。运行中的 Run 保留原批准 Plan 的引用，追加修正单独记录，Developer 回应其影响；需要重订方案时显式交给 Monitor，不静默覆盖原 Plan。

Developer Worker 不直接管理业务数据库和队列。

它只能通过 Runtime Adapter 接收任务，执行结果由 Backend 负责持久化。

---

# 第五部分：Ticket 与 Action

## 12. Ticket

Ticket 是正式研发需求。

默认用途为 DEVELOPMENT；仅在 Action 需要通过 Ticket 与用户交互时使用 INTERACTION，用于记录问题与答复，不走研发分析、审批和执行队列。

### 12.1 数据模型

```ts
type ExecutionAuthorization = 'REQUIRES_APPROVAL' | 'AUTHORIZED';

interface Ticket {
  id: string;
  projectId: string;

  purpose: 'DEVELOPMENT' | 'INTERACTION'; // 默认 DEVELOPMENT
  sourceActionId?: string; // INTERACTION Ticket 关联的 Action

  title: string;
  description: string;

  status: TicketStatus;

  executionAuthorization: ExecutionAuthorization;

  createdFromConversationId: string;

  currentPlanId?: string;

  createdAt: number;
  updatedAt: number;
}
```

### 12.2 Ticket 状态

```ts
type TicketStatus =
  | 'CREATED'
  | 'ANALYZING'
  | 'NEEDS_INFO'
  | 'PLAN_READY'
  | 'AWAITING_APPROVAL'
  | 'CHANGES_REQUESTED'
  | 'APPROVED'
  | 'QUEUED'
  | 'IN_PROGRESS'
  | 'PAUSED'
  | 'BLOCKED'
  | 'REVIEW'
  | 'DONE'
  | 'FAILED'
  | 'CANCELLED';
```

基本流程：

```text
CREATED
   |
   v
ANALYZING
   |
   +----> NEEDS_INFO
   |          |
   |          v
   +------ ANALYZING
              |
              v
          PLAN_READY
              |
              v
      +-------+-------+
      |               |
      v               v
AWAITING_APPROVAL   (已授权)
      |               |
      v               |
   APPROVED <---------+
      |
      v
    QUEUED
      |
      v
  IN_PROGRESS
      |
      v
    REVIEW
      |
      v
     DONE
```

异常状态：

- BLOCKED
- FAILED
- CANCELLED

### 12.3 Ticket 与执行授权分离

必须区分：

- 是否创建了 Ticket。
- 是否批准了 Plan。
- 是否授权执行。
- 是否成功进入 Queue。

Ticket 状态和执行授权不是同一个概念。

执行授权以 Ticket 为单位，不维护单独的授权范围或命令清单。未授权 Ticket 等待用户批准方案并授权执行；已授权 Ticket 生成方案后，由 Backend 自动记录当前方案的批准并入队。

Assistant 不直接创建正式研发 Ticket，只能生成简短标题和描述，保存为聊天消息中的 Ticket 草稿。界面展示“创建 Ticket”和“创建 Ticket 并授权开发”两个选项，用户点击后由 Backend 直接程序创建，不再经过 LLM 决定、重写或执行创建操作。未点击前不创建 Ticket、不调用 Monitor，也不创建开发 Job。即使用户在聊天中明确说“直接做”，仍需点击创建选项，不能从自然语言自动授予执行授权。

草稿与消息一起持久化；按钮只提交草稿 ID 和创建方式，实际内容使用已展示的服务端草稿。重复点击或网络重试只返回同一 Ticket，不能创建副本或借第二次点击提升授权。

以上研发状态流适用于 DEVELOPMENT Ticket；INTERACTION Ticket 只承载来源 Action 的交互。非阻塞待答复问题可使用 NEEDS_INFO，来源 Action 实际等待时为 BLOCKED，全部问题关闭后为 DONE；其授权字段不触发任何调度。

### 12.4 两种创建方式

**方式 A：点击“创建 Ticket”，分析后等待授权**

用户：

“增加一个导出功能，但先不要开发，给我方案。”

流程：

1. Assistant 整理简短 Ticket 草稿，用户点击“创建 Ticket”后由 Backend 创建。
2. executionAuthorization = REQUIRES_APPROVAL。
3. Monitor 分析需求。
4. 生成 Plan。
5. Ticket 进入 AWAITING_APPROVAL。
6. 用户审批。
7. Backend 创建 QueueJob。
8. Developer 执行。

**方式 B：点击“创建 Ticket 并授权开发”**

用户：

“增加一个导出功能，直接做吧。”

流程：

1. Assistant 整理简短 Ticket 草稿，用户点击“创建 Ticket 并授权开发”后由 Backend 创建。
2. executionAuthorization = AUTHORIZED。
3. Monitor 分析需求。
4. 生成 Plan。
5. Backend 根据 Ticket 授权自动批准当前 Plan 并入队。
6. Developer 执行。

不要求用户另行指定授权范围，也不因方案版本变化或自动风险分类重复请求授权。

用户明确要求“先不要开发”或撤回授权时，取消尚未开始的 Job，并将执行授权改为 REQUIRES_APPROVAL；已运行的任务按中断流程处理，确认停止前保留资源锁。

### 12.5 Plan Version

每个 Ticket 可以有多个 Plan 版本。

```ts
interface DevelopmentPlan {
  id: string;
  ticketId: string;

  version: number;

  summary: string;
  steps: PlanStep[];

  risks: string[];
  affectedFiles?: string[];

  status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';

  createdAt: number;
}
```

审批记录绑定具体 Plan Version，便于追溯实际执行的方案。

新版本不复用旧版本的审批记录；Ticket 仍为 AUTHORIZED 时，由 Backend 自动记录新版本的批准，无需用户再次审批。用户明确要求暂不开发时，按撤回授权处理。

运行中的 Run 固定引用启动时的 Plan 版本；方案更新不改变正在执行的 Run。已完成或取消的 Ticket 不因新增方案而自动再次执行。

### 12.6 批量草稿与创建（1.5）

Assistant 使用 `workbench_propose_tickets({ tickets })` 一次保存完整草稿组，每项包含组内唯一 key、简短标题、描述（含验收要点）和 dependsOn。dependsOn 引用本组 key 或同项目已有研发 Ticket 的完整 ID。一条消息最多 20 项，草稿可以在回复完成前整体修订；修订生成新的草稿组 ID，旧按钮请求拒绝。保留单 Ticket 草稿与按钮的兼容路径，多次单 Ticket 提议不能静默覆盖之前的草稿。

聊天卡片展示所有草稿及依赖，提供“创建全部 Ticket”和“创建全部 Ticket 并授权开发”。未点击前不创建 Ticket、Monitor 或开发 Job。回复完成后才允许点击；Assistant 自述“已授权”、自然语言“直接做”及请求中额外字段不产生执行授权。

Backend 根据已经展示的服务端草稿，在同一事务中创建全部 Ticket、解析 key 为真实 ID、保存全部依赖和草稿消费结果；全部提交后再触发分析。任一引用、归属或依赖校验失败时全部回滚。重复点击、并发请求、网络重试返回同一组 Ticket，不能创建副本，也不能把普通创建提升为授权开发。首版不增加部分选中、逐项不同授权或复杂批次实体。

### 12.7 Ticket 依赖与调度（1.5）

首版只支持同项目 DEVELOPMENT Ticket 的前置依赖，允许多个前置与多个后续，禁止自依赖、重复边和循环。INTERACTION Ticket 不参与研发依赖。创建时允许引用已有 Ticket，开发前可在详情页修改依赖并重新分析方案；已有工作区后拓扑固定，运行中的任务不热修改依赖。确需调整拆分时创建新 Ticket。

依赖满足的条件为：上游成功完成开发与必要的本地部署验证，进入 REVIEW 或 DONE，并存在与该成功成果对应的不可变源码快照。无需等待用户逐项验收。上游的所有传递依赖必须仍对应当前成功版本，不允许多个上游混用同一祖先的不兼容版本。旧 Ticket 仅在原成功 Run 的源码快照仍与工作区一致时补建成果，不能将未经验证的新修改冒认为旧成果。

授权与就绪分开判断：未授权 Ticket 只能分析；已授权且已生成方案的 Ticket 可保留 QUEUED / Job PENDING，依赖未满足时展示“等待上游成果”及具体原因，不创建 Developer Run、不占项目写入位、不阻塞其他可执行任务。优先级不绕过依赖。上游失败、取消、暂停或返工均保留依赖并等待，不级联取消、不无限重试、不隐式授权。

Monitor 可先给出初步方案；依赖就绪后，正式开发方案须基于固定成果校正，按原 Ticket 授权自动批准新版本。领取时再次校验授权、方案对应的输入版本和依赖状态。重启、恢复与重复事件均遵循同一条件；手动恢复不能绕过依赖。上游成功后自动唤醒符合条件的下游。

### 12.8 上游返工与验收（1.5）

下游启动时固定使用的上游 resultId 与源码 commit。上游返工或产生新成果时，不静默替换运行中下游的代码、不自动中断或重跑。页面标明当前成果基于旧上游版本，旧成果不能当作依赖最新版继续放行新的后续任务或直接验收。

用户通过“提交修改意见”要求更新下游后，重新分析并采用新版输入。需要更换基线时保留原工作区，在新的修订工作区从原成功成果继续集成新上游；原工作区发生未验证修改时先明确报告，不能丢弃修改。合并冲突在当前授权开发中诊断、解决并复测，无需重复授权。

最终部署保存其对应成果与所包含的上游成果版本，允许用户在当前实际部署上分别验收其中的 Ticket。验收要求该 Ticket 自身处于 REVIEW、版本与当前成果一致、依赖未过期，并重新验证实际部署版本。不能仅因声明依赖就视为包含成果，不能在验收下游时自动将所有上游标记 DONE。历史部署恢复不将旧源码冒认为最新成果。

### 12.9 验收与 Git 提交登记（已实现）

验收请求明确绑定 resultId，以及需要部署时的 deploymentId。Backend 将已验证成果的 commit 登记到可见的验收分支 `workbench/accepted/<ticketId>/<resultId>`，保存本机用户身份、请求及完成时间、实际部署、固定依赖版本和验收时尚未验收的上游。不重新收集当前工作区文件，不修改 HEAD、暂存区或主分支，不自动推送。Git 登记与核验成功后才将 Ticket 标记 DONE；登记与数据库间发生中断时，重启或重试可复用原成果和同 SHA 分支继续。分支指向不同提交时明确失败，禁止覆盖。

请求通过 Scheduler 管理的持久验收队列执行，与项目开发、维护和部署互斥；只读工作仍可执行。排队与登记期间 Ticket 保持 REVIEW；失败保留错误和重试入口。同一 Ticket / resultId 的并发、重复点击与请求重试幂等。排队后成果、依赖、部署或 Ticket 状态变化时重新核验，失效请求不能完成验收。无需等待未验收但已就绪的上游，不因验收下游而改变上游状态；详情展示尚未验收的实际输入。默认分支集成单独处理，详情按实际 Git 祖先关系展示默认分支是否包含提交，不能以验收状态推断已合并。

接口仍为 `PATCH /api/tickets/:id`，请求 `{ status: "DONE", resultId, deploymentId }`，部署模式 NONE 时 deploymentId 为空。新请求返回 202 及验收记录，已完成请求的重试返回 200；不允许与 executionAuthorization 混合提交。`GET /api/tickets/:id/acceptance` 返回当前成果、验收记录与历史、实际依赖的验收状态、验收分支有效性和默认分支包含情况。历史 DONE 没有记录时明确显示未登记，不自动改写历史。

## 13. Direct Action

Action 用于不需要正式研发流程的一次性操作。

例如：

- 查询项目状态。
- 调查一个错误。
- 运行测试。
- 检查依赖。
- 修改配置。
- 创建、修改或修复项目的本地部署配置和脚本。
- 执行维护命令。

### 13.1 数据模型

```ts
interface DirectAction {
  id: string;
  projectId: string;

  type: 'INVESTIGATION' | 'MAINTENANCE' | 'COMMAND';

  description: string;

  executionMode: 'READ_ONLY' | 'ISOLATED_WRITE' | 'WORKSPACE_WRITE';

  status:
    | 'PENDING'
    | 'RUNNING'
    | 'INTERRUPTING'
    | 'PAUSED'
    | 'BLOCKED'
    | 'COMPLETED'
    | 'FAILED'
    | 'CANCELLED';

  requestedByConversationId: string;

  workspaceId?: string; // 写入 Action 必填，明确操作主仓库还是指定 Worktree
  interactionTicketId?: string; // 需要用户答复时使用，不额外调度该 Ticket
  executionRunId?: string;

  createdAt: number;
  finishedAt?: number;
}
```

Action 不需要正式 Development Plan。

但是需要遵守调度规则。用户明确提出的 Action 即视为授权，不增加独立审批流程。

Action 确实需要用户补充信息或决定时，复用或创建关联 INTERACTION Ticket 承载问题、答复及修正输入。能继续独立工作时 Action 保持 RUNNING，实际遇到答案依赖时才进入 BLOCKED；交互 Ticket 不生成 Plan 或重复执行的 Job。

### 13.2 部署配置维护 Action（1.4 已实现）

用户可以通过 Assistant 聊天要求接入或调整本地部署，例如：“给这个项目配置自动本地部署”“把构建命令改成 pnpm build”“修改验收地址”“修复部署脚本”。Assistant 将这些明确执行请求创建为 MAINTENANCE Action，不要求用户创建或批准正式研发 Ticket；仅咨询部署方案或查询现状时先回答，不擅自修改。

Assistant 只负责读取现状、确定项目与目标 Workspace、创建 Action；实际修改由队列中的执行者完成。项目级维护定位到已登记配置所属 Workspace；针对 Ticket 修复部署时，自动绑定该 Ticket 的工作区，在其 `.workbench/`（或已登记相对路径）下修改或创建配置与脚本，不能改主仓库代替修复。配置及脚本须进入该 Ticket 的 Git 成果。修改正在开发或部署的项目时遵循项目写入串行规则，默认排队，只有用户明确要求时才中断当前任务。

Action 应检查现有构建、服务、端口和验收域名，完成配置或脚本修改及适当验证，保留 Diff、命令日志、结果与来源 Conversation。完成后 Assistant 聊天提供真实 Action ID / 详情入口，不得将“已排队”描述为配置已生效或站点已更新。常规维护不增加审批；确实缺少用户提供的地址、凭证等必要信息时，通过关联 INTERACTION Ticket 提问。

修改后的配置随工作区源码进入新成果；Ticket 后续部署使用自身成果里的配置，项目主工作区的配置只会通过后续源码同步进入 Ticket。已经进行中的部署沿用启动时冻结的配置版本。变更配置本身不自动重新部署旧 Ticket，用户可以在聊天中明确要求“修改配置并重新部署 T-xxx”，以 deployAfterTicketId 指定目标，由同一维护 Action 按顺序执行并记录 Ticket 与版本。纯重新部署已有成果使用程序执行的维护 Action，不重复调用 Developer；Assistant 回复中可直接打开关联 Action。

---

# 第六部分：执行调度系统

## 14. Project Scheduler

每个项目有独立 Scheduler。

Scheduler 是项目内唯一的执行调度中心。

负责：

- 维护项目任务队列。
- 任务分类。
- 任务优先级。
- Worker 调度。
- 工作区互斥锁。
- 任务中断。
- 任务恢复。
- 任务取消。
- 执行状态恢复。

### 14.1 核心架构决策

MVP：

- 每项目一个 Developer Worker。
- 每项目最多一个 WORKSPACE_WRITE 任务同时执行。
- 项目之间可以并行。
- 只读操作可以与开发任务并行，使用只读工具或 read-only 配置。
- 独立工作区操作可以并行，但必须保证资源隔离。
- 修改当前项目工作区的任务必须进入项目写入队列。

核心原则：

**不是一个项目只能有一个执行者，而是同一份工作区同一时间只能有一个写入者。**

## 15. 执行模式

所有执行任务必须明确执行模式。

```ts
type ExecutionMode = 'READ_ONLY' | 'ISOLATED_WRITE' | 'WORKSPACE_WRITE';
```

### READ_ONLY

不修改项目文件、Git 状态或共享运行资源。

例如：

- 读取源代码。
- 查看 Git 历史。
- 分析架构。
- 检查日志。

允许并行，默认使用只读工具或 read-only 配置；不额外建设跨平台的强隔离执行器。

### ISOLATED_WRITE

修改独立资源，不影响当前开发 Worktree。

例如：

- 在独立临时目录执行构建。
- 使用独立测试数据库。
- 在独立 Worktree 进行维护。

资源隔离可靠时允许并行。

### WORKSPACE_WRITE

修改当前项目工作区或共享开发资源。

例如：

- 修改代码。
- 修改配置。
- 安装依赖。
- 格式化代码。
- 修改锁文件。
- 执行可能改变项目文件的测试。

必须进入项目写入队列。

## 16. QueueJob

Ticket 和 Action 统一转换成 QueueJob。

```ts
interface QueueJob {
  id: string;
  projectId: string;

  jobType: 'TICKET' | 'ACTION';
  targetId: string;

  executionMode: ExecutionMode;

  priority: number;

  status:
    | 'PENDING'
    | 'CLAIMED'
    | 'RUNNING'
    | 'INTERRUPTING'
    | 'PAUSED'
    | 'BLOCKED'
    | 'COMPLETED'
    | 'FAILED'
    | 'CANCELLED';

  createdAt: number;
  claimedAt?: number;
  startedAt?: number;
  finishedAt?: number;

  retryCount: number;

  interruptedByJobId?: string;
  resumeFromJobId?: string;
  interruptible: boolean; // 默认 true；已知不能安全中断的任务设为 false
}
```

队列规则：

- SQLite 持久化。
- 原子领取。
- 同优先级按照创建时间排序。
- 长时间等待的任务可以逐步提升有效优先级。
- URGENT 不代表自动中断当前任务。
- 不能重复领取。
- 必须支持 Backend 重启后的恢复。

BLOCKED 表示执行状态不确定，或任务已经遇到一个必须取得答案、当前尚不能满足的依赖。不能仅因存在待答复问题就阻塞整个任务；非阻塞问题单独保持待答复，Ticket / Job 仍为 IN_PROGRESS / RUNNING。Run 的 WAITING_USER 只表示实际等待。

实际等待时记录当前依赖的 questionIds 与原因；“恢复任务”不能绕过这些未满足的依赖，其他非阻塞未答复问题不妨碍继续。等待用户不代表执行已停止，不能因此释放写入占用；关联执行尚未确认停止时，保留资源锁并阻止该项目领取新的写入任务。

模型仅返回 BLOCKED 而没有当前实际等待的问题依赖时，Backend 继续诊断；存在其他非阻塞问题不能作为接受 BLOCKED 的理由。初次 FAILED 报告也先进行一次诊断复核；后续 FAILED 必须附带 diagnostics 证据。继续诊断保持原 Job、授权、Worktree 和写入占用，每轮追加 Run 并关联上一 Run，沿用 Thread；前一 Run 标为 CONTINUED，界面显示“已转入诊断”。

Backend 最多追加两轮诊断纠正，限制的是提前结束后协调器追加的 Turn 数，不限制 Agent 在单轮内调查、修复、复测的次数或运行时长。两轮后仍提交无效 BLOCKED 或缺少诊断的 FAILED，则明确记为 FAILED 并保存未完成项，不无限重新派发。执行状态不明、后台进程未确认停止或 Runtime 异常，不走该自动继续分支。

优先级建议：

```ts
const JOB_PRIORITY = {
  LOW: 10,
  NORMAL: 50,
  HIGH: 80,
  URGENT: 100,
};
```

优先级只影响尚未开始的任务。

已经执行的任务不会因为新任务优先级更高而自动中断。

## 17. 即时维护任务与开发任务的关系

当 Developer Worker 正在执行 Ticket 时，用户提出即时维护需求：

| 操作                 | 处理方式     |
| -------------------- | ------------ |
| 只读调查             | 可以并行     |
| 查看日志             | 允许安全并行 |
| 独立环境构建         | 隔离后并行   |
| 修改当前配置         | 排队         |
| 修改当前代码         | 排队         |
| 安装当前项目依赖     | 排队         |
| 当前 Worktree 格式化 | 排队         |
| 用户要求立即处理     | 请求中断     |

普通维护任务默认排队。

用户明确要求立即处理时，才允许发起中断流程。

Assistant 不应该擅自中断正在进行的开发。

## 18. 工作区互斥锁

同一个 Worktree 同一时间只能有一个写入者。

```ts
interface WorkspaceLock {
  id: string;
  projectId: string;

  workspaceId: string;

  holderJobId: string;
  holderRunId: string;

  lockType: 'WRITE';

  acquiredAt: number;
  leaseExpiresAt: number;

  status: 'ACTIVE' | 'RELEASING';
}
```

规则：

1. 获取锁必须通过 SQLite 事务。
2. 同一 Worktree 只能有一个 ACTIVE WRITE Lock。
3. 执行期间定期续约。
4. 任务崩溃后不能仅凭 Lease 过期就释放锁。
5. 必须确认相关 Runtime Turn 和子进程已经停止。
6. 锁释放必须幂等。

除了 Worktree，还应识别共享资源：

- 数据库。
- 开发服务。
- 端口。
- 依赖缓存。
- 其他共享目录。

不同 Worktree 不代表所有资源都天然隔离。

---

# 第七部分：任务中断与恢复

## 19. 中断机制

用户可以通过 Assistant 请求：

“中断当前开发，先处理这个维护任务。”

中断流程：

```text
用户提出紧急维护请求
          |
          v
Assistant 创建 Action
          |
          v
Scheduler 检查当前任务
          |
          v
请求 Developer Interrupt
          |
          v
等待 Codex Runtime 确认
          |
          v
等待关联进程停止
          |
          v
保存执行上下文
          |
          v
保存 Git 状态
          |
          v
将原 Job 设置为 PAUSED
          |
          v
确认资源释放
          |
          v
执行即时维护任务
          |
          v
维护任务完成
          |
          v
重新检查原 Worktree
          |
          v
恢复原开发任务
```

不能只发送 interrupt 请求就释放锁。

必须确认：

- Turn 已终止。
- 关联子进程已停止。
- 工作区状态已记录。
- 相关资源可以安全释放。

## 20. 不可中断任务

某些操作不能安全中断。

例如：

- 数据库迁移。
- 不可逆外部操作。
- 关键文件写入过程。
- 必须保持事务完整性的命令。

这类任务需要声明：

```ts
interruptible: false;
```

如果当前任务不可中断：

- 拒绝立即抢占。
- Action 保持 PENDING。
- Assistant 告知用户原因。
- 等待当前操作完成。

不得为了抢占而直接强制终止关键操作。

## 21. 恢复机制

恢复不是简单重新发送上一条 Prompt。

需要保存恢复上下文：

```ts
interface ResumeContext {
  jobId: string;
  previousRunId: string;

  workspaceId: string;

  originalBaseCommit: string;
  currentHeadCommit: string;

  workingTreeStatus: string;

  interruptionReason: string;

  maintenanceActionIds: string[];

  maintenanceSummary: string;

  resumeInstructions: string;
}
```

恢复流程：

1. 检查原 Worktree 是否存在。
2. 检查 Git HEAD。
3. 检查未提交修改。
4. 检查维护任务对工作区的影响。
5. 检查测试和外部资源状态。
6. 生成 ResumeContext。
7. 创建新的 Developer Run。
8. 恢复原 Developer Thread，或创建新的恢复 Thread。
9. 要求 Developer 重新检查工作区后再继续。

如果无法确认工作区状态，任务进入 BLOCKED，不能自动继续写入。

## 22. Run 历史

一个 Job 可以有多个 Run。

```text
Ticket T-101
  |
  +-- Run R-101-1
  |       |
  |       +-- INTERRUPTED
  |
  +-- Run R-101-2
          |
          +-- COMPLETED
```

每个 Run 保留：

- Codex Thread ID。
- Turn ID。
- 开始和结束时间。
- Git HEAD。
- 工作区状态。
- 日志。
- 中断原因。
- 恢复上下文。
- 测试结果。
- 执行报告。

---

# 第八部分：Git 与工作区管理

## 23. Git Worktree

正式 Ticket 默认使用独立 Git Worktree。

例如：

```text
~/projects/
  pai/
  cooking-assistant/

~/dev-workbench/
  data/
    workbench.db

  workspaces/
    pai/
      T-101/
      T-102/
      A-201/

    cooking-assistant/
      T-201/

  runtimes/
    pai/
    cooking-assistant/

  logs/
  artifacts/
```

主仓库仍然位于用户原来的目录。

Workbench 保存元数据、Runtime 数据、Worktree 及用于验收和恢复的部署产物。

### 23.1 Ticket Workspace

每个 Ticket：

1. 记录 Base Commit。
2. 创建独立分支。
3. 创建 Git Worktree。
4. Developer 在 Worktree 中开发。
5. 保存 Diff。
6. 记录测试结果。
7. 保留 Worktree 和分支。

完成后不自动合并主分支。

由用户决定合并、保留或放弃。

### 23.2 Action Workspace

只读 Action 可以读取项目主仓库或指定 Worktree。

写入 Action 必须明确目标 Workspace。

如果修改正在执行的 Ticket Worktree，则必须排队或中断原任务。

如果使用独立 Worktree，可以在资源隔离可靠时并行。

### 23.3 项目自动本地部署（1.4 已实现）

本地部署是需要运行环境进行验收的项目交付阶段。项目默认使用 AUTO，文档 / 库等无需运行环境时显式选择 NONE。流程为：开发与测试 → 构建当前 Ticket 工作区 → 部署本地环境 → 验证实际验收地址与版本 → REVIEW → 用户验收 DONE。部署阶段仍属于原 Ticket Job，显示构建、部署、验证进度，完成前不释放项目写入占用，不创建重复开发 Job。Ticket 开发授权包含按项目既定配置执行本地部署，无需每次另行审批。源码开发、部署和用户验收分别记录；运行期间 Run 可显示 DEPLOYING，部署失败保留开发成果。

不同项目采用各自的配置和脚本，首版使用轻量配置与命令，不建设插件平台。建议将配置保存在项目 `.workbench/deploy.json`，脚本放在同目录；登记的项目配置位置是统一入口。至少定义构建命令、本地部署命令、验证命令和验收 URL，支持恢复上个可用版本的命令。静态网站可以发布目录和切换入口，服务项目可以更新运行目录并通过 systemd 或容器维护，前后端项目可以按自身需要编排步骤。

Backend 直接运行配置中的程序并管理日志、退出状态与调度，不让 LLM 在每次交付时临时决定如何部署。执行时显式传入项目、Ticket、Run、源码 Workspace、部署版本及产物位置，脚本不能仅凭自身所在目录推断发布来源。部署配置路径映射到 Ticket 自身工作区，从该次保存的 TicketResult Git commit 读取配置及 scripts 的原始文件内容，并冻结到部署产物目录；不回退读取主仓库文件，不跟随符号链接，也不接受未进入成果的忽略文件。配置缺失或失效时，在当前 Ticket 工作区修复并重新保存成果。每次部署保留配置与脚本快照；主仓库后续修改不影响已保存的验收版本，历史产物恢复继续使用原冻结配方。验收通过后配置和脚本随源码一起合回主分支。带 deployAfterTicketId 的配置维护 Action 自动绑定目标 Ticket 工作区，不允许显式指向主仓库或其他工作区。项目配置的修改按第 13.2 节执行。

部署记录持久化关联 projectId、ticketId、jobId、runId、源码内容版本、配置版本、验收 URL、阶段、日志及结果。源码版本覆盖工作区未提交与未跟踪文件，不能只用 HEAD 表示产物版本。构建从 Ticket 工作区生成产物，本地部署不要求先合并主分支；远端生产发布继续沿用明确请求的发布流程。

只有退出状态正常且实际验收地址验证通过才进入 REVIEW。验证包括服务健康、部署版本、入口引用资源与项目必要的冒烟检查，不能仅凭 HTTP 200 或 Agent 声称已部署认定完成。静态项目先发布资源、最后原子切换入口，并保留旧资源满足已打开页面的请求；失败尽量保留或恢复上个可用版本。持久服务独立于 Codex Turn 运行，记录服务、端口与日志信息。

部署失败时保留开发成果与部署日志，技术故障先诊断、修复和复测；支持只重试部署阶段，避免重新执行已完成的开发。缺少必要用户信息时通过 Ticket 交互。项目尚未配置部署或配置失效时明确展示待配置 / 部署失败，不能静默跳过而显示可验收。Backend 重启后先核对部署记录、进程和实际版本，再继续未完成阶段，不盲目重复有副作用的步骤。

首版每项目可共用固定验收地址，沿用已有域名与服务。记录当前站点对应的 Ticket / Run / 部署版本；被后续部署替换的 Ticket 明确显示站点当前版本，支持从保存的产物重新部署该 Ticket 版本，不声称固定地址始终对应历史 Ticket。部署各 Worktree 不自动解决无关 Ticket 源码变更的累积；有依赖的 Ticket 按第 23.4 节集成固定上游成果。历史产物恢复使用保存的产物与冻结配置，跳过重建和模型调用，创建新部署记录并关联 restoredFromId；验收完成时再次核对真实版本，防止站点被其他部署替换后误验收。

---

### 23.4 依赖成果与工作区集成（1.5）

每次成功开发保存不可变 TicketResult，关联 Ticket / Run / Workspace、源码快照、内部 Git commit 和传递上游 resultId。使用独立临时 Git index 捕获已跟踪与未忽略的新文件，保留用户原 index、HEAD 和未提交修改，不把成果保存等同于主分支提交或合并。内部 ref 保持成果可恢复；返工成果保留前一成果的 Git 祖先关系，便于真正的三方合并。

下游以固定上游成果创建独立 Worktree，并合并其他必要上游；传递依赖按实际 Git 祖先去重。Developer 解决冲突并提交当前分支上的合并，完成前检查所有输入 commit 均为 HEAD 祖先且没有未解决冲突。未通过时继续诊断，不能伪造“依赖已集成”。Diff 基于实际集成基线显示本 Ticket 修改，冲突解决保留在执行历史中。

运行与恢复固定已有 Workspace 和输入，不随上游变更漂移。用户明确要求更新新版上游时才创建修订工作区，保留旧工作区；不能覆盖未知修改。部署与验收使用实际成果版本，构建不能静默修改已验证源码；发现变化须重新测试并交付。依赖源码传递和 Git 操作仍遵循项目单写入者规则，不修改主分支。

# 第九部分：Codex Runtime

## 24. Runtime Adapter

业务层不能直接依赖 Codex App Server 的底层协议。

建立独立 Runtime Adapter。

```ts
interface CodexRuntime {
  start(): Promise<void>;
  stop(): Promise<void>;

  createThread(options: ThreadOptions): Promise<ThreadInfo>;

  resumeThread(threadId: string): Promise<ThreadInfo>;

  startTurn(threadId: string, input: AgentInput): Promise<TurnInfo>;

  interruptTurn(threadId: string, turnId: string): Promise<void>;

  subscribe(handler: (event: CodexEvent) => void): () => void;
}
```

Runtime Adapter 负责：

- 启动 Codex App Server。
- 管理 JSON-RPC 通信。
- 创建和恢复 Thread。
- 创建 Turn。
- 中断 Turn。
- 监听事件。
- 处理超时和异常。
- 转换底层事件。
- 维护 Runtime 状态。
- 处理服务端发起的工具调用、用户输入和审批请求，通过受控 Backend 回调响应，不将原始协议交给浏览器。

### 24.1 开发中的非阻塞提问（待实现）

默认使用 `approvalPolicy = "never"`，已授权开发不逐项审批。问题与执行状态分开保存，一个任务可以有多个待答复问题；不建立独立审批中心、针对问题的依赖图调度器或第二个写入者；Ticket 之间的前置依赖按第 12.7 节处理。

| 方式       | Agent 行为                                                           | 执行状态                                                |
| ---------- | -------------------------------------------------------------------- | ------------------------------------------------------- |
| 非阻塞提问 | 发布问题、立即取得 questionId，继续不依赖答案的工作                  | Ticket / Job 保持 IN_PROGRESS / RUNNING，问题单独待答复 |
| 阻塞等待   | 当前步骤必须依赖指定问题的答案、已无可继续的独立工作，说明原因后等待 | BLOCKED / WAITING_USER，关联实际等待的 questionIds      |

例如，缺少测试环境地址时可先完成代码、单元测试和文档，实际需要连接测试环境时才等待。不得猜测用户尚未决定的值；问题不再需要时关闭并说明原因，不得通过关闭问题跳过必要验收。

Workbench 业务工具契约如下，属于待实现的应用接口，不表示同名底层 RPC 已存在：

- `workbench_ask_user({ question, blocking: false })`：默认发布非阻塞问题并立即返回，不挂起原 Turn。
- `workbench_ask_user({ question, blocking: true, reason })`：问题已经构成当前依赖时发布并等待。
- `workbench_wait_for_user({ questionIds, reason })`：原非阻塞问题后来成为实际依赖时等待；相关答案已可用则直接返回。
- `workbench_get_inputs()`：在步骤或工具调用边界读取当前任务的答复和修正信息。
- `workbench_ack_input({ inputId, summary })`：回应已读取的输入，说明做了什么调整、哪些仍待完成，生成可见处理回执。
- `workbench_close_question({ questionId, reason })`：答案已解决问题或问题不再需要时关闭，保留原因。

提问工具按当前 Run 与工具调用 ID 去重，重试不生成重复问题；明确的新问题使用新的调用 ID。问题关联稳定 Job 和来源 Run，后续诊断 / 恢复 Run 可沿用问题，当前 Run 明确记录等待关系。开始等待前接收已经保存的相关答复，避免继续等待已答复问题。

Action 通过关联 INTERACTION Ticket 展示问题与输入，不增加研发 Plan 或 Job。此类执行交互 Ticket 仍由 Backend 创建；Assistant 只能提议正式研发 Ticket 草稿。

### 24.2 用户主动向 Developer 追加信息（待实现）

Ticket 开发中提供“发送给 Developer”入口，用户不必等待 Agent 提问，就能补充事实、纠正理解或调整当前 Ticket 的实现要求。它与“发表评论”“提交修改意见给 Monitor”明确区分，不经 LLM 重写内容或再次决定接收者。

- 答复必须指定 questionId；无 questionId 的输入为主动修正，不能误答其他问题。
- 输入沿用当前任务的授权、Job 和工作区，不重新审批、新建 Job 或启动第二个 Developer。独立新需求由用户另建 Ticket，不扩展到其他任务。
- 针对同一事项的冲突按服务端保存顺序处理，后续明确修正优先；有歧义时针对具体冲突提问，仍可做独立工作。
- Developer 在讨论和报告中回应修正及影响，保留原批准 Plan。已送达不表示正在运行的命令已撤回；要求立即停止时仍使用已有中断 / 取消操作。
- 发给项目 Assistant 的消息不会自动进入 Developer Thread；未来若提供转发，须明确目标任务并复用同一输入投递流程。

尚未授权的 Ticket 不通过此入口启动开发。暂停、失败或等待中的任务可以保存输入，显示“待恢复后投递”，不因保存消息自动重启；仍有效的阻塞请求收到答复后可继续原 Run。DONE / CANCELLED 的开发输入拒绝投递并说明任务已结束，用户仍可评论或明确创建后续 Ticket。

### 24.3 输入保存、投递与处理回执（待实现）

前端提交时生成 clientMessageId。Backend 在同一事务内保存输入和投递事件，校验任务归属与已有授权；唯一键为 `(projectId, jobId, clientMessageId)`，重复提交只返回同一输入，不重复派发。

每个 Job 使用持久化 sequence 排序，保存提交时关联的 Run 以及实际接收的 Run / Thread / Turn，不能依赖时间或随机 UUID 猜测先后。切换诊断 / 恢复 Run 时，未投递消息可跟随同一 Job，经执行状态核验后交给新的当前 Run；不能误投给其他 Job 或过期 Thread。

| 状态             | 含义                                                                   |
| ---------------- | ---------------------------------------------------------------------- |
| SAVED            | Backend 已持久化，不代表 Developer 已收到                              |
| QUEUED           | 等待当前执行接收，或等待恢复后的安全投递时机                           |
| DELIVERED        | Runtime / 业务工具已确认接收，不代表修改已完成                         |
| PROCESSED        | Developer 已读取并回应如何处理，附可见说明；不代替代码、测试及用户验收 |
| DELIVERY_UNKNOWN | 请求已发出但缺少可靠回执，送达情况待核实                               |
| FAILED           | 明确投递失败，保留原因，可重试同一输入                                 |
| STALE            | 目标任务已结束，不能再投递                                             |

Runtime 支持运行中追加输入时，Adapter 投递给当前执行，不中断正在执行的命令，不新建并行写入者。不支持时通过业务工具读取，或在下一安全 Turn 边界带入，界面如实显示 QUEUED；不能声称即时送达，也不为投递普通消息强杀或重启 Runtime。

问题和输入保存在数据库，WebSocket 只做通知；重连用 REST 还原。Backend / Runtime 重启不自动重放不确定执行，恢复上下文带入问题、输入及回执。已确认接收的输入不作为新指令重复投递；DELIVERY_UNKNOWN 先核对 Runtime 历史或 Agent 回执，不盲目重发，不宣称无法保证的严格一次交付。

### 24.4 阻塞原生请求、答复与恢复（待实现扩展）

真正等待答案，或底层协议要求同步答复时：

1. 保存独立 questionId、来源 Run、原生请求标识与等待原因，在 Ticket 展示。
2. 记录当前实际等待的 questionIds，保持原执行与写入占用，不因等待释放锁。
3. 请求仍有效时，转换并发送对应协议响应，继续原 Run，不重复启动任务。
4. 请求失效、Turn 已结束或 Runtime 已退出时，先保存答复，按已有恢复流程核验进程、工作区与授权，再交给恢复 Run，不发送到过期请求。
5. 继续前接收已保存的主动修正，保留处理顺序与回执；其他非阻塞问题仍可待答复。

原生用户输入、审批及其他必须同步返回的请求按实际协议等待，不能伪造空答案实现非阻塞；非阻塞提问使用 Workbench 自有业务工具。`approvalPolicy = "never"` 下被直接拒绝且只返回错误的操作，不假设存在可答复请求，按技术诊断流程处理。宿主机强制限制不能由业务授权绕过。

### 24.5 Runtime 能力核验与实现边界

以上为 Workbench 目标交互契约。运行中输入、Thread / Turn 校验、原生响应及回执，必须核对当前安装的 Codex App Server 协议和实际接口后实现，不凭空假设 RPC 名称、字段或原生非阻塞能力。

Adapter 向业务层暴露可用投递方式与明确结果，浏览器不直接调用底层协议。不能确认原生能力时，保留数据库输入和可见的延迟投递路径，不静默丢弃。不增加多用户权限、命令白名单、审批中心或额外开发进程。

Assistant 对话运行时显示等待 / 回复状态与已等待秒数；超过一分钟仍无正文时提示等待较长，允许停止当前回复。`POST /api/conversations/:id/interrupt` 只中断对应 Conversation 的 Assistant Turn，不重启整个项目 Runtime，不影响 Developer。启动中尚未获得 Turn ID 时先保存本进程的中断意图，取得 ID 后发送；收到中断请求的响应不等于执行结束，须等到 Turn 终态后解除忙碌限制。已生成正文和历史消息保留，停止后可继续发送。模型长时间没有输出不直接认定 Runtime 已退出，不盲目重发可能已经产生 Action / 草稿的对话。

## 25. Runtime 生命周期

Runtime 由 Backend 自动启动并维护。Backend 启动、项目注册或恢复启用后，自动为 ACTIVE 项目准备 Runtime；异常退出后按退避策略重启，聊天也按需确保 Runtime 就绪。

普通界面不要求用户点击启动、停止或重启 Runtime。归档、暂停项目以及关闭 Backend 时停止维护。Runtime 重建后，Backend 自动核验受影响任务并续跑已授权的 Ticket；执行状态仍不确定的 Job 保留为 BLOCKED。

运行期间约每 5 秒核对 Runtime 的 PID、进程启动标识和子进程对象状态，不能只凭内存对象或数据库中的 RUNNING 判断存活。发现异常后立即使等待中的 RPC / Turn 结束，清理已确认归属的旧进程组，再按 1、2、4 秒递增退避重启 Runtime，最长退避 30 秒；正常运行 60 秒后重置 Runtime 退避。健康检查不以日志静默或任务运行时长作为终止条件。

任务自动恢复沿用原 Job、开发授权和 Worktree，追加独立 Run，关联上一 Run 并优先恢复同一 Thread。停止后保存工作区快照，续跑前再次核对；要求旧进程及子进程已确认停止、HEAD 与执行基线一致、快照未被额外修改、项目启用、开发角色启用、Ticket 仍授权且没有当前必须答复的问题。恢复上下文携带已有修改、报告和未完成事项，要求先核对现场再继续，不能盲目重放失败命令。恢复标记持久化，Backend 重启后仍能处理，单个 Job 不并行启动多个续跑。

同一 Job 最多自动续跑 3 次，使用递增退避；达到上限记为 FAILED 并保留现场。人工明确恢复后重新计数。无法确认停止、缺少基线、工作区变化、待答复问题或授权撤销时保留 BLOCKED，并在 Ticket 记录原因；暂停项目或停用开发角色期间不自动续跑。可能含外部副作用的写入 Action 暂不自动续跑；只读 Action 可在同样核验条件下恢复。时间线显示开始自动恢复和恢复完成。

每个项目独立管理 Runtime：

```ts
interface ProjectRuntimeManager {
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;

  assistant: AssistantAgent;
  monitor: MonitorAgent;
  developer: DeveloperWorker;

  scheduler: ProjectScheduler;
}
```

Runtime 生命周期：

```text
STOPPED
   |
   v
STARTING
   |
   v
RUNNING
   |
   v
STOPPING
   |
   v
STOPPED
```

异常状态：

- ERROR
- RECOVERING

Runtime 必须能够独立重启。

项目 Runtime 崩溃不应该影响其他项目。

## 26. Agent Thread 管理

每个项目至少维护：

| Agent     | Thread 策略                              |
| --------- | ---------------------------------------- |
| Assistant | 每项目一个持久化 Thread                  |
| Monitor   | 每项目一个持久化 Thread                  |
| Developer | 按开发任务独立；诊断 / 恢复可沿用 Thread |

Thread ID 必须保存到数据库。

Thread 失效时允许重新创建，但需要重新注入项目知识和必要的历史上下文。

不能只依赖 Thread 历史保存项目知识。

---

# 第十部分：项目知识库

## 27. Project Knowledge

每个项目有独立知识目录。

```text
project/
  .workbench/
    project-profile.md
    architecture.md
    conventions.md

    decisions/
      ADR-001.md
      ADR-002.md

    summaries/
      T-101.md
      T-102.md
```

建议由 Workbench 在项目仓库内管理 `.workbench/`，并提供用户可配置的 Git 忽略策略，避免把临时运行状态或敏感信息提交到仓库。

知识内容包括：

- 项目简介。
- 技术栈。
- 架构概览。
- 编码规范。
- 重要技术决策。
- Ticket 执行摘要。
- 重要开发约定。

Assistant 和 Monitor 可以读取。

Developer 根据任务获取必要内容。

Thread 压缩或重建后，知识仍然存在。

---

# 第十一部分：数据库模型

## 28. 核心数据表

至少创建以下表：

| 表                      | 用途                                          |
| ----------------------- | --------------------------------------------- |
| projects                | 项目                                          |
| project_runtime_configs | 项目 Runtime 配置                             |
| conversations           | 对话                                          |
| messages                | 消息                                          |
| agents                  | 逻辑 Agent                                    |
| agent_threads           | Codex Thread                                  |
| tickets                 | 正式研发需求                                  |
| ticket_dependencies     | 同项目研发 Ticket 前置依赖                    |
| ticket_results          | 不可变源码成果及传递输入版本                  |
| plans                   | 开发方案                                      |
| approvals               | 用户或基于 Ticket 授权自动生成的方案批准记录  |
| actions                 | 即时任务                                      |
| queue_jobs              | 统一执行队列                                  |
| agent_runs              | 执行记录                                      |
| workspaces              | Git Worktree                                  |
| workspace_locks         | 工作区锁                                      |
| execution_events        | 执行事件                                      |
| deployments             | 部署阶段、配置 / 源码版本、进程身份与产物记录 |
| run_questions           | 多条问题、答复关联及实际等待状态（待实现）    |
| run_inputs              | 答复 / 修正、有序投递及处理回执（待实现）     |
| events                  | 业务事件                                      |
| outbox_events           | Transactional Outbox                          |

### 28.1 关系

```text
Project
  |
  +-- Conversations
  |      |
  |      +-- Messages
  |      +-- Tickets
  |      +-- Actions
  |
  +-- Agents
  |      |
  |      +-- AgentThreads
  |      +-- AgentRuns
  |
  +-- Tickets
  |      |
  |      +-- Plans
  |      +-- Approvals
  |      +-- QueueJobs
  |
  +-- Actions
  |      |
  |      +-- QueueJobs
  |
  +-- Workspaces
  |
  +-- WorkspaceLocks
  |
  +-- Events
```

### 28.2 Agent 与 Thread 分离

Agent 表示逻辑角色。

AgentThread 表示实际 Codex 会话。

一个 Agent 可以拥有多个 Thread。

Developer 各任务使用独立 Thread，同一任务可在一个 Thread 中产生多个 Run / Turn。交互记录关联稳定 Job 与实际 Run，不能只依赖当前 Thread 的内存状态。

### 28.3 持久化原则

所有核心状态都保存在 SQLite。

不允许只把任务状态放在内存中。

Backend 重启后应能够恢复：

- 项目。
- 对话。
- Ticket。
- Action。
- Queue。
- Agent Thread。
- Run。
- Workspace Lock。
- Runtime 配置。

### 28.4 开发交互数据（待实现）

采用两类轻量记录，不建立新的审批系统：

- `run_questions`：id、projectId、jobId、ticketId、sourceRunId、question、blocking、waitingReason、status(OPEN / ANSWERED / CLOSED)、closeReason、createdAt、updatedAt。一个 Job 可有多个问题；ANSWERED 只表示用户保存了答复，不等于 Agent 已处理。
- `run_inputs`：id、projectId、jobId、ticketId、sourceRunId、questionId(可空)、clientMessageId、sequence、kind(ANSWER / CORRECTION)、author(USER)、content、deliveryStatus、deliveredRunId / threadId / turnId、processedSummary、error、createdAt、updatedAt。

输入的 Job、问题及展示用 Ticket 必须属于同一执行任务；Action 通过 sourceActionId / interactionTicketId 关联，不能误投给其他任务。重试仍引用同一 inputId，delivery 变化和处理说明写入 Event / Outbox，保留历史。

已有单个 `pendingQuestion` 仅兼容旧阻塞请求；新能力以问题列表为准，不用一个字段覆盖前一个问题。迁移保留旧问题及答复，缺少送达证据时不伪造 DELIVERED / PROCESSED。Run 的等待上下文保存当前实际依赖的 questionIds，不要求所有 OPEN 问题均已答复。

### 28.5 批量草稿与依赖数据（1.5）

- messages.ticketDraftBatch 保存草稿组及消费后的 Ticket ID；旧 ticketDraft 继续读取。
- ticket_dependencies 保存同项目有向无环依赖边，禁止自依赖、跨项目及交互 Ticket。
- ticket_results 保存 runId 唯一的不可变源码成果，包含 commit、snapshot 与传递 inputs；tickets.currentResultId 指向当前成功版本。
- plans.dependencyInputs 记录分析时实际采用的版本；未就绪初步方案使用 null，正式领取前校正。workspaces.dependencyInputs 固定本次源码输入。
- deployments.resultId 在构建前关联已保存且与工作区一致的源码成果；部署命令获得 WORKBENCH_RESULT_ID 和 WORKBENCH_SOURCE_COMMIT，版本标识同时记录 resultId/sourceCommit。需要独立提取源码的脚本应从该 commit 构建完整成果，不依赖工作区是否 git add，也不读取构建期间漂移的源码。用成果输入版本判断是否覆盖上游验收，不从当前依赖图猜测历史部署内容。旧部署只在源码快照一致时补关联。

---

# 第十二部分：Backend API

## 29. REST API

### Projects

```http
GET    /api/projects
POST   /api/projects
GET    /api/projects/:id
PATCH  /api/projects/:id
DELETE /api/projects/:id
```

删除项目应采用安全归档或明确确认机制，不应直接删除用户的 Git 仓库。

### Conversations

```http
GET    /api/projects/:projectId/conversations
POST   /api/projects/:projectId/conversations

GET    /api/conversations/:id
GET    /api/conversations/:id/messages
POST   /api/conversations/:id/messages
POST   /api/conversations/:id/interrupt
POST   /api/conversations/:id/messages/:messageId/ticket
POST   /api/conversations/:id/messages/:messageId/tickets
```

### Tickets

```http
GET    /api/projects/:projectId/tickets
POST   /api/projects/:projectId/tickets

GET    /api/tickets/:id
GET    /api/tickets/:id/dependencies
PUT    /api/tickets/:id/dependencies
PATCH  /api/tickets/:id

POST   /api/tickets/:id/approve
POST   /api/tickets/:id/request-changes
POST   /api/tickets/:id/cancel

GET    /api/tickets/:id/runs
GET    /api/tickets/:id/timeline
GET    /api/tickets/:id/discussion
POST   /api/tickets/:id/comments
GET    /api/tickets/:id/diff
GET    /api/tickets/:id/deployments
POST   /api/tickets/:id/deploy
POST   /api/deployments/:id/activate
GET    /api/tickets/:id/plans

# 1.3 待实现的开发协作接口
GET    /api/tickets/:id/questions
POST   /api/tickets/:id/questions/:questionId/answers
GET    /api/tickets/:id/inputs
POST   /api/tickets/:id/inputs
POST   /api/tickets/:id/inputs/:inputId/retry
```

### Actions

```http
GET    /api/projects/:projectId/actions
POST   /api/projects/:projectId/actions

GET    /api/actions/:id
POST   /api/actions/:id/execute
POST   /api/actions/:id/cancel

# 1.3 待实现：通过关联交互 Ticket 展示，投递给来源 Action 的同一 Job
GET    /api/actions/:id/questions
POST   /api/actions/:id/questions/:questionId/answers
GET    /api/actions/:id/inputs
POST   /api/actions/:id/inputs
POST   /api/actions/:id/inputs/:inputId/retry
```

### Queue / Execution

```http
GET    /api/projects/:projectId/queue
GET    /api/projects/:projectId/execution

POST   /api/projects/:projectId/jobs/:jobId/interrupt
POST   /api/projects/:projectId/jobs/:jobId/resume
POST   /api/projects/:projectId/jobs/:jobId/cancel

GET    /api/projects/:projectId/jobs/:jobId/runs
GET    /api/runs/:id/logs?after=0&limit=200
GET    /api/runs/:id/events
```

### Agents / Runtime

```http
GET    /api/projects/:projectId/agents
GET    /api/projects/:projectId/runtime
GET    /api/projects/:projectId/deployment-config
GET    /api/projects/:projectId/deployments

POST   /api/projects/:projectId/runtime/start
POST   /api/projects/:projectId/runtime/stop
POST   /api/projects/:projectId/runtime/restart
```

所有 API 必须检查资源归属关系、必要的 Ticket 授权和操作状态，不引入多用户角色权限系统。

需要补充的轻量交互接口：

```http
POST   /api/tickets/:id/respond
```

`respond` 兼容现有阻塞请求，新增答复接口按 questionId 处理，非阻塞答复不视为任务恢复命令；重复提交不得重复恢复或派发任务。Ticket 验收完成仍通过 `PATCH /api/tickets/:id` 从 REVIEW 转为 DONE。

新增 `inputs` 请求体为 `{ clientMessageId, expectedJobId, content }`；问题答复同样携带这些字段，questionId 由路径指定。Backend 原样保存并确定 ANSWER / CORRECTION，返回 inputId 与真实 deliveryStatus，不让 LLM 重写或推断目标。expectedJobId 过期则明确报错，刷新后由用户选择目标，不静默转发给新任务。

问题列表返回 blocking / waiting 状态；输入列表返回顺序及投递 / 处理回执，讨论页通过 REST 重建完整记录。仅明确 FAILED 的输入可通过 retry 幂等重试；DELIVERY_UNKNOWN 先核实，STALE 不再派发。

## 30. WebSocket

使用统一 WebSocket：

```text
/ws
```

事件类型：

```ts
type WorkbenchEvent =
  | 'conversation.message'
  | 'conversation.updated'
  | 'ticket.created'
  | 'ticket.updated'
  | 'action.created'
  | 'action.updated'
  | 'queue.updated'
  | 'job.started'
  | 'job.interrupting'
  | 'job.paused'
  | 'job.resumed'
  | 'job.recovering'
  | 'job.recovered'
  | 'job.completed'
  | 'job.failed'
  | 'agent.status'
  | 'runtime.status'
  | 'deployment.updated'
  | 'workspace.locked'
  | 'workspace.unlocked'
  | 'run.question.created'
  | 'run.question.updated'
  | 'run.input.saved'
  | 'run.input.delivery_updated'
  | 'run.input.processed';
```

前端实时显示：

- Agent 输出。
- Ticket 状态。
- Action 状态。
- 队列变化。
- Developer 执行进度。
- Runtime 状态。
- 中断和恢复状态。
- 多条问题、当前实际等待依赖及答复。
- 开发输入的保存、投递、处理及失败回执（待实现）。

WebSocket 断线后必须通过 REST 重新同步。

不允许仅依赖 WebSocket 事件维护业务状态。

## 31. Transactional Outbox

重要业务状态变化必须通过数据库事务持久化。

例如用户审批 Ticket：

同一事务中：

1. 写入 Approval。
2. 更新 Plan 状态。
3. 更新 Ticket 状态。
4. 创建 QueueJob。
5. 写入 Event。
6. 写入 Outbox Event。

然后由 Outbox Dispatcher 发布事件。

这样即使 Backend 在事务提交后、事件发布前崩溃，也不会丢失调度事件。

所有事件消费者必须支持幂等处理。

---

# 第十三部分：前端设计

## 32. 页面结构

页面上的日期和时间统一使用浏览器通过 `Intl.DateTimeFormat().resolvedOptions().timeZone` 得到的时区，包括聊天、Ticket 列表与讨论、执行记录、日志和时间线；使用一致的 24 小时制，并显示当前浏览器时区。Backend 继续保存绝对时间戳，不预先转换为服务器或固定地区时间。原始日志和机器可读 ISO 时间保留原值。

采用 Project-first 的工作台布局。

主要页面：

1. Dashboard
2. Projects
3. Project Workspace
4. Ticket Detail
5. Action Detail
6. Queue
7. Agents / Runtime
8. Settings

## 33. Dashboard

展示所有项目：

- 项目名称。
- 仓库路径。
- Runtime 状态。
- Assistant 状态。
- Developer 状态。
- 当前执行任务。
- 等待任务数量。
- 最近执行结果。

不在全局层面创建一个跨项目 Developer Queue。

全局 Dashboard 只是汇总项目状态。

## 34. Project Workspace

进入项目后的主要工作界面。

建议布局：

```text
+-------------------------------------------------------+
| Project: Pai                         Runtime: Running |
+---------------+---------------------------------------+
|               |                                       |
| Navigation    |           Project Assistant           |
|               |                                       |
| Chat          |  Conversation                         |
| Tickets       |                                       |
| Actions       |                                       |
| Queue         |                                       |
| Knowledge     |                                       |
| Agents        |                                       |
|               |                                       |
|               +---------------------------------------+
|               | Message Input                         |
+---------------+---------------------------------------+
```

默认显示 Assistant。

用户可以在聊天中直接发起项目讨论、调查、创建需求和维护任务。

## 35. Ticket Detail

详情参考 GitHub Issue 的阅读顺序。默认显示讨论：标题与状态在上方，需求正文作为首条内容，下方按时间显示用户评论、修改意见、Monitor 的各版方案回复以及 Developer 的执行与测试结果。每条内容标明作者、时间和方案版本；完整方案可以展开，历史内容刷新后保留，不能只取项目最近事件而丢失旧反馈。

主栏底部提供 Markdown 输入与预览，按用途呈现明确操作；1.3 新增“发送给 Developer”及按问题答复属于待实现能力：

- **发表评论**：只保存评论，不调用 Agent、不改变方案或开发授权。
- **提交修改意见**：保存意见并触发 Monitor 回应和修订方案；仅在允许修订的 Ticket 状态下可用，不授予开发权限。已授权 Ticket 继续遵循既有授权规则。
- **发送给 Developer**（待实现）：向明确标出的当前开发任务追加修正，显示“已保存 / 待投递 / 已送达 / 已处理”及异常状态；普通评论不隐式投递。
- **答复此问题**（待实现扩展）：在对应卡片答复并关联 questionId，支持多条待答复问题。非阻塞问题标注“开发继续中”，真正阻塞时显示依赖的问题及原因。

问题、答案、主动修正和 Developer 的处理说明按时间进入同一讨论流。侧栏显示待答复数量与实际等待状态，非阻塞未答复问题不将整个 Ticket 显示为 BLOCKED。刷新、切换项目或重连后，正文与真实投递状态仍可查看。

右侧显示开发授权、当前方案、工作区和执行状态；方案待授权时，由用户点击“批准并执行”进入开发。方案、执行与测试、Git Diff 和时间线仍可通过页签查看。

1.4 本地部署交付（已实现）：显示构建 / 部署 / 验证阶段、日志、部署版本、验收地址和“打开验收页面”。记录当前固定地址对应的 Ticket / Run，历史版本被替换时明确提示。配置缺失或部署失败时提供问题原因与部署阶段重试入口，不将旧页面展示为本 Ticket 已就绪的验收环境；只有所需部署验证通过后才允许进入 REVIEW 和用户验收 DONE。

1.5 依赖展示：聊天显示完整草稿组和两个批量创建按钮；Ticket 显示前置、阻塞的后续、等待原因、实际采用的成果版本及过期提示。开发前可修改依赖，保存后重新分析。队列保留等待项并说明等待的上游，不显示为正在开发。最终部署包含当前 Ticket 的确切成果时，可在该地址分别验收链中各项。

Ticket 详情应包含：

- Overview
- Discussion
- Analysis
- Plan
- Approval
- Execution
- Git Diff
- Tests
- Timeline

执行记录与时间线必须按 Ticket 查询全部关联历史，包括中断、恢复和旧 Run，不依赖项目 Snapshot 的最近 100 条数据。运行时交互 Ticket 还应包含来源 Action 的执行记录。时间线按发生顺序显示业务状态变化，流式输出归入 Run 日志，避免大量输出淹没关键事件。

每个 Run 的执行过程按命令、工具调用、文件修改、Agent 回复和异常显示，包含命令目录、退出码、耗时和输出。日志展开时增量读取并持续更新，断线保留已加载内容并重试；未知事件保留在可展开的原始记录中。命令完成的聚合输出不能与已收到的增量重复拼接；缺少完成记录时明确显示“未记录完成”或“已中断”，不推断成功。测试保留 PASSED / FAILED / NOT_RUN 的真实区别。

`logs` 返回 `{ events, nextCursor, hasMore }`；游标使用持久化事件写入顺序，不能使用毫秒时间或随机 UUID。默认每页 200 条，上限 500 条；前端连续读取剩余页后再轮询新事件，关闭日志停止轮询，重新展开从已读位置继续。

Timeline 显示完整过程：

```text
Ticket Created
    |
Monitor Analysis
    |
Plan Generated
    |
Plan Approved
    |
Queued
    |
Developer Started
    |
Code Changes
    |
Tests Completed
    |
Local Build / Deploy / Verify (1.4, when required)
    |
Review
    |
Done
```

## 36. Queue 页面

显示：

- 当前任务。
- 等待任务。
- 优先级。
- 执行模式。
- 当前 Worker。
- 工作区锁。
- 任务状态。
- 预计执行顺序。

支持：

- 查看任务详情。
- 调整待执行任务优先级。
- 取消任务。
- 请求中断当前任务。
- 恢复暂停任务。

## 37. 即时维护交互

当用户要求修改配置，而 Developer 正在执行 Ticket 时：

Assistant 应告知：

“当前项目正在执行 Ticket T-101。这个操作需要修改项目文件，可以排队等待，也可以请求中断当前任务后优先处理。”

用户可以选择：

- 排队等待。
- 中断当前任务后执行。

默认排队。

用户明确表达中断意图时，可以直接发起中断请求；如果意图不明确，先确认。

界面需要展示中断进度、维护执行结果和原任务恢复状态。

部署配置和脚本的创建、修改与修复也使用上述维护交互，可直接通过 Assistant 聊天发起，详见第 13.2 节。维护 Action 与项目开发、部署共用写入队列；配置修改完成后反馈配置位置、验证结果及后续部署如何生效。用户明确要求同时重新部署指定 Ticket 时执行并展示结果；仅修改配置时不宣称旧 Ticket 已重新部署。

用户仅纠正当前 Ticket 要求或补充事实时，使用“发送给 Developer”，不创建 Action、排入维护队列或中断开发；独立维护任务仍遵循上述排队 / 抢占流程。

---

# 第十四部分：内部工具的执行边界

## 38. 角色与执行约定

本系统面向可信本机环境中的单用户使用，不提供多租户安全隔离或复杂权限管理。

角色分工由 Backend 工具路由、任务状态和 Runtime 默认配置落实，不宣称 Prompt 或工作目录能够提供操作系统级隔离。

### Assistant

- 允许只读项目调查。
- 允许创建业务对象。
- 不允许直接修改项目。
- 不允许绕过 Scheduler。

### Monitor

- 允许读取项目。
- 允许生成 Plan。
- 不允许修改项目。
- 不允许自行批准。

### Developer

- 允许在指定 Worktree 写入。
- 允许执行授权的测试和开发命令。
- 默认使用当前项目和任务的工作目录，不要求技术上禁止跨项目读取。
- 不允许自动合并主分支。
- 按 Ticket 或 Action 内容执行，无需额外的授权范围配置。

### Backend

负责：

- 项目归属与任务状态校验。
- 数据库操作。
- 审批。
- Queue。
- Runtime 管理。
- 资源锁。
- 基础操作记录，不建设独立审计平台。

## 39. 本地 Web 安全

采用适合本地内部工具的基础防护，不建设账号、角色或审核中心。

要求：

- 默认只监听 localhost。
- 本机默认无需账号登录。
- 仅接受已配置的 Host 和 Origin，写接口使用 JSON，WebSocket 同样校验 Origin。
- 文件读取、Diff、日志和下载接口从已注册项目或任务解析路径，防止路径穿越和误读无关文件。
- 浏览器通过 Ticket / Action 提交操作，不提供绕过队列的任意命令执行接口。
- 不将 Codex Runtime 接口暴露给前端。
- 不将 API Key 和敏感配置发送给浏览器。
- 执行依据 Ticket / Action 授权，不增加逐条命令白名单或重复风险审批。

如需局域网或反向代理访问，通过显式配置启用，并使用一个访问令牌或代理层认证即可，不建设多用户权限系统；不能默认开放。

---

# 第十五部分：异常处理与恢复

## 40. Backend 重启

Backend 启动时执行恢复流程：

1. 读取项目列表。
2. 检查 Runtime 状态。
3. 恢复 Agent Thread 信息。
4. 恢复 Queue。
5. 检查 CLAIMED / RUNNING / INTERRUPTING Job。
6. 检查相关进程和 Turn。
7. 检查 Workspace Lock。
8. 重建各项目 Scheduler。
9. 对中断任务先标记 BLOCKED 并保留写入占用，核验已记录的进程身份并停止归属明确的旧进程组。
10. 按第 25 节保存并核验恢复快照，自动续跑满足条件的授权 Ticket；持久化的待恢复记录也继续处理。无法核验的任务保持 BLOCKED，不重放结果不确定的操作。

## 41. Runtime 崩溃

项目 Runtime 崩溃时：

- 只影响当前项目。
- 其他项目继续运行。
- 保存当前 Run 状态。
- 检查关联进程。
- 检查工作区。
- 自动重建 Runtime，按第 25 节核验后自动续跑符合条件的任务，无需用户点击恢复。
- 无法确认状态时进入 BLOCKED。

## 42. 执行失败

普通测试失败先继续诊断，不能仅将等待超时解释为外部阻塞。执行报告增加 `diagnostics: string[]`，记录实际证据、采取的措施、结果和尚未解决的原因；未知原因明确说明，未运行测试保留 NOT_RUN。恢复任务时携带上次报告、诊断记录、工作区快照及剩余事项，优先处理上次未完成的验证，避免重做已完成内容或只重复失败命令。

执行失败时保留：

- 错误信息。
- Codex 原始错误。
- Runtime 状态。
- Git 状态。
- 日志。
- 测试结果。
- 相关事件。

不能因为任务失败就自动删除 Worktree。

---

# 第十六部分：实施计划

## 43. 开发阶段

采用分阶段开发，但最终目标是完整实现本文档中的系统。

### M0：项目基础

目标：建立可运行的工程骨架。

- 创建 pnpm Monorepo。
- 创建 React Web。
- 创建 Fastify Backend。
- 配置 TypeScript。
- 配置 SQLite 和 Drizzle。
- 配置 Zod。
- 建立基础日志系统。
- 建立 REST 和 WebSocket。
- 建立统一错误处理。
- 建立开发和生产启动脚本。

验收：

- 可以本地启动前后端。
- 浏览器可以访问。
- SQLite 可以正常读写。
- WebSocket 可以连接。
- 基础 API 可用。

### M1：多项目管理

- 创建 Project 模型。
- 注册已有 Git 仓库。
- 项目列表和详情。
- 项目独立 Runtime 配置。
- 项目启动和停止管理。
- 项目目录和权限检查。

验收：

- 可以创建多个项目。
- 每个项目关联不同 Git 仓库。
- 项目之间互不影响。

### M2：Codex Runtime 与 Project Assistant

- 实现 Codex Runtime Adapter。
- 实现 App Server 启动和管理。
- 实现 Thread 创建和恢复。
- 实现 Turn 创建和事件订阅。
- 实现 Assistant Agent。
- 实现持久化对话。
- 实现项目上下文注入。
- 实现 Assistant 工具调用。

验收：

- 每个项目有独立 Assistant Thread。
- 用户可以与 Assistant 持续对话。
- Assistant 可以读取项目代码。
- Assistant 能区分普通讨论和任务请求。
- Backend 重启后可以恢复对话。

### M3：Monitor 与 Ticket

- 实现 Monitor Agent。
- 实现 Ticket 创建。
- 实现 Plan 版本管理。
- 实现审批。
- 实现创建时执行授权。
- 实现 Ticket 状态机。
- 实现审批事件。

验收：

- Assistant 能从对话整理 Ticket 草稿，用户点击后由 Backend 创建。
- Monitor 能分析需求。
- Monitor 能生成 Plan。
- 用户可以审批和要求修改。
- 已授权任务能够进入待执行状态。

### M4：Action 与统一队列

- 实现 Direct Action。
- 实现执行模式分类。
- 实现 QueueJob。
- 实现项目级 Scheduler。
- 实现优先级。
- 实现 SQLite 原子领取。
- 实现幂等和异常恢复。
- 实现多项目并行。

验收：

- Ticket 和 Action 统一调度。
- 项目内写入任务串行。
- 项目之间并行。
- 只读任务可以安全并行。

### M5：Developer 与 Git Worktree

- 实现 Developer Worker。
- 实现独立 Developer Thread。
- 实现 Ticket Worktree。
- 实现 Action 执行。
- 实现测试执行。
- 实现 Git Diff。
- 实现执行报告。
- 实现 Workspace Lock。

验收：

- Developer 可以独立开发 Ticket。
- Action 可以执行维护操作。
- 同一 Worktree 不会出现并发写入。
- Git Diff 可以在前端查看。
- 不自动合并主分支。

### M6：中断与恢复

- 接入 Runtime Interrupt。
- 实现 INTERRUPTING。
- 实现 PAUSED。
- 保存 ResumeContext。
- 实现维护任务优先执行。
- 实现原任务恢复。
- 实现不可中断任务保护。
- 实现崩溃后的状态检查。

验收：

- 可以安全中断开发任务。
- 可以先执行即时维护任务。
- 可以恢复原开发任务。
- 无法安全恢复时进入 BLOCKED。
- 不会因为中断而丢失已有代码修改。

### M7：完整工作台

- Dashboard。
- Project Workspace。
- Ticket Detail。
- Action Detail。
- Queue 页面。
- Agent 状态页面。
- 实时事件。
- 日志查看。
- Runtime 管理。
- 完整的错误处理和恢复。

M7 后续批量与依赖补齐（1.5）：按批量草稿与事务创建 → 依赖校验 / 调度 → 不可变源码传递 → 部署覆盖验收的顺序实现。按第 52.9–52.13 节验证完整链路；首版不包含跨项目依赖、复杂图编辑器或多种依赖类型。

M7 后续协作补齐（1.3 待实现）：非阻塞问题与依赖等待、开发中主动修正、输入幂等保存与运行中投递、Agent 处理回执、重连及恢复后的输入衔接。先核验实际 Codex 协议，再按第 52.1–52.6 节验收；只保存评论或仅通过 Mock 测试不代表真实投递已完成。

验收：

- 用户可以通过浏览器完成完整工作流。
- 无需直接操作 Codex CLI。
- 系统重启后能够恢复项目和任务状态。

---

# 第十七部分：端到端验收

## 44. 场景一：普通项目讨论

1. 创建 Project A。
2. 打开 Assistant。
3. 询问项目架构。
4. Assistant 读取项目并回答。

预期：

- 不创建 Ticket。
- 不创建 Action。
- 不进入开发队列。

## 45. 场景二：只读代码调查

1. 用户要求调查某个模块。
2. Assistant 执行只读调查。
3. 返回代码位置、实现逻辑和分析结果。

预期：

- 不修改项目。
- 不需要 Developer Worker。
- 可以与其他开发任务并行。

## 46. 场景三：创建正式需求

1. 用户提出新功能。
2. Assistant 整理草稿，用户点击“创建 Ticket”后由 Backend 创建。
3. Monitor 分析代码。
4. 生成 Plan。
5. 用户审批。
6. Ticket 进入 Queue。
7. Developer 执行。
8. 前端展示 Diff 和测试结果。

预期：

完整实现 Ticket 生命周期。

## 47. 场景四：创建时授权执行

1. Assistant 整理草稿，用户选择“创建 Ticket 并授权开发”。
2. Backend 直接创建 AUTHORIZED Ticket。
3. Monitor 分析并生成 Plan。
4. Backend 检查 Ticket 已授权且可执行。
5. Backend 自动批准当前 Plan 并入队。
6. Developer 执行。

预期：

授权 Ticket 后即可执行，无需声明授权范围，也无需再次手动审批 Plan。

## 48. 场景五：即时维护任务

1. 用户要求修改配置。
2. Assistant 创建 Action。
3. Developer Worker 空闲。
4. Action 立即执行。

预期：

不需要创建正式 Ticket。

## 49. 场景六：维护任务排队

1. Developer 正在开发 T-101。
2. 用户要求修改配置。
3. Action A-201 创建。
4. A-201 进入 Queue。
5. T-101 完成。
6. Developer 执行 A-201。

预期：

不会并发修改同一工作区。

## 50. 场景七：中断和恢复

1. Developer 正在执行 T-101。
2. 用户要求中断并先执行 A-201。
3. Runtime 确认停止。
4. 保存 T-101 状态。
5. 执行 A-201。
6. 检查 T-101 Worktree。
7. 恢复 T-101。

预期：

任务能够安全暂停和恢复。

## 51. 场景八：多项目并行

1. Project A 执行 T-101。
2. Project B 执行 T-201。
3. 两个项目分别运行自己的 Runtime 和 Scheduler。

预期：

两个项目能够同时执行，不互相阻塞。

## 52. 场景九：Backend 重启

1. Developer 正在执行任务。
2. Backend 重启。
3. 系统恢复项目和任务状态。
4. 检查 Runtime、进程、Worktree 和 Lock。
5. 自动续跑满足第 25 节条件的授权 Ticket，不能核验的任务进入 BLOCKED。

预期：

不会因为重启导致重复执行或错误释放锁。

## 52.1 场景十：非阻塞提问后继续开发（待验收）

1. Developer 在已授权 Ticket 内非阻塞询问测试环境地址，取得 questionId。
2. 用户暂不答复，Developer 继续代码、单元测试及文档等独立工作。
3. 用户答复，Developer 在同一 Job / 工作区收到输入并说明验证安排。

预期：问题单独待答复，任务保持运行；不重复授权、新建 Job 或产生第二个写入者，显示真实投递与处理状态。

## 52.2 场景十一：独立工作完成后才等待（待验收）

1. 同一任务有多个 OPEN 问题，Developer 继续独立部分。
2. 需要测试环境时，等待对应 questionId 并说明原因，Run 进入 WAITING_USER。
3. 用户答复当前依赖，其他非阻塞问题仍待答复，任务继续。

预期：仅等待实际依赖；不猜答案、不丢其他问题、不释放未确认停止的写入占用，不要求全部问题均已答复才继续。

## 52.3 场景十二：主动纠正正在开发的 Codex（待验收）

1. Developer 正在处理 A319 外观，用户点击“发送给 Developer”补充“普通航线使用云际，川航历史场景仍保留川航”。
2. Backend 原样保存并投递，Developer 回应并据此继续开发和验证。
3. 用户再次明确修正同一事项，Developer 按顺序处理并说明取舍。

预期：无需先提问或转给 Assistant / Monitor 重新解释，不重新审批、不覆盖原 Plan；保留正文、发送人、实际目标及处理说明，不宣称正在执行的命令已被自动撤回。

## 52.4 场景十三：重试、重连与送达竞态（待验收）

1. 重复提交同一 clientMessageId，或断线后重试。
2. 投递时 Turn 刚结束，核对当前 Run 或显示 QUEUED 等待同一 Job 的下一时机。
3. Runtime / Backend 重启后重新打开问题、输入与回执。
4. 模拟发出请求后丢失回执，显示 DELIVERY_UNKNOWN，核对历史或处理回执后再决定是否重试。

预期：不重复保存、盲目重发、误投或丢内容；可靠回执才显示 DELIVERED / PROCESSED，不因保存消息恢复暂停或状态不确定的执行。

## 52.5 场景十四：阻塞原生请求与结束后的输入（待验收）

1. 原生同步请求按协议等待，答复后继续同一 Run。
2. 请求失效后提交答案，保存并交由经核验的恢复流程，不发给过期请求。
3. 对 DONE / CANCELLED 发送开发输入返回明确错误，仍可评论或由用户另建后续 Ticket。
4. 将任务改为 Action，通过同一 INTERACTION Ticket 验证多条问题与输入协作。

预期：不伪造原生答案、不自动启动新开发，不额外创建 Action 的研发 Plan / Job。

## 52.6 场景十五：实际 Runtime 投递能力（待验收）

1. 核验当前 Codex App Server 协议，分别测试支持及不支持运行中追加输入的路径。
2. 支持时，在真实长任务仍运行时提交答复或修正，记录 Runtime 回执及 Developer 的实际回应。
3. 不支持时显示延迟状态，通过业务工具读取或下一安全 Turn 边界送达，不强制终止运行。

预期：真实协议与实际执行证据验证运行中投递；Mock 单独验证去重、状态、竞态及恢复。不能用只更新数据库或页面标签替代真实投递验收。

## 52.7 场景十六：自动本地部署后验收（1.4 待验收）

1. 给静态网站和服务项目分别配置各自的构建、部署、验证程序及验收地址。
2. 授权 Ticket，在独立 Worktree 中完成修改，保留未提交文件与新资源。
3. 验证 Backend 自动执行项目配置，界面显示构建、部署、验证阶段及日志，未创建重复 Job、未再次请求开发或本地部署授权。
4. 从实际 HTTPS 地址核对部署版本、入口及关键资源；所需检查通过后才进入 REVIEW，并可打开页面验收。
5. 模拟构建 / 部署失败、配置缺失、Backend 重启及后续 Ticket 替换固定地址，验证诊断、保留上个版本、阶段重试、版本识别和历史产物重新部署。

预期：实际页面对应本 Ticket 的产物，源码存在、旧页面返回 200 或 Agent 宣称完成均不能代替部署验收；重试部署不重复开发、不丢失成果，未知执行先核验。服务在 Codex Turn 结束后仍可访问。

## 52.8 场景十七：聊天发起部署配置维护（1.4 待验收）

1. 在 Assistant 中要求“给项目配置自动本地部署”或“修改部署脚本”，创建真实 MAINTENANCE Action，记录 Conversation 与明确的目标 Workspace。
2. 确认没有创建正式研发 Ticket / Plan 或要求独立审批；Assistant 不能自行绕过队列写文件。仅咨询部署方案时不创建写入 Action。
3. 同项目有开发或部署时默认排队；只有用户明确要求时才中断。进行中的部署保留启动时的配置快照，后续部署使用新配置，旧 Base Commit 不使配置回退。
4. 验证配置变更、Diff、日志及实际检查结果可查询，Assistant 给出 Action 入口，不把排队中说成已生效。缺少必要用户信息时通过 INTERACTION Ticket 提问。
5. 分别测试“修改配置”和“修改配置并重新部署 T-xxx”：前者只更新配置，后者按明确目标顺序执行并验证实际部署版本。

预期：用户通过聊天即可维护项目部署方式，保持原有 Action 生命周期与串行执行规则，无需重复授权，也不把配置维护误当正式研发需求。

---

## 52.9 场景十八：批量草稿创建与授权（1.5）

1. Assistant 在一次回复中提出 A、B、C 三项，B 依赖 A，C 依赖 A 与 B；点击前没有正式 Ticket / Monitor / 开发 Job。
2. 分别选择普通批量创建和授权批量创建，核对展示内容、真实 ID 与全部依赖一致，创建不再次调用 Assistant。
3. 测试重复点击、并发请求、刷新、失败回复、过期草稿、无效引用及跨项目引用。

预期：全部成功或全部回滚，授权不升级；普通创建仅分析，授权创建按依赖自动执行。草稿组刷新后保留，未创建的草稿不能被重复单 Ticket 调用覆盖。

## 52.10 场景十九：依赖筛选与恢复（1.5）

1. 下游优先级高于上游，先授权下游；确认其等待但不占写入位，无关任务仍可执行。
2. 上游分别处于未授权、运行、暂停、失败、取消或返工状态，验证等待原因及禁止提前开发。
3. 上游成功进入 REVIEW 后自动校正下游方案并放行，无需逐项验收或再次授权；未授权的下游仍不开发。
4. 重启 Backend、重复事件及手动恢复均不能绕过依赖或重复创建 Job。修改依赖时禁止循环、自依赖和开发后的拓扑热修改。

预期：就绪、授权、方案版本和项目写入互斥同时满足才领取；依赖失败不级联取消、不无限重试、不饿死其他可执行任务。

## 52.11 场景二十：实际源码成果传递（1.5）

1. A 创建未提交源文件，B 实际读取并使用 A，C 实际读取 A 与 B；验证主分支、A 的原 index / HEAD 和未提交状态保留。
2. 多个独立上游各修改不同文件，验证下游实际包含所有成果，并按祖先去重。
3. 两个上游修改同一文件制造冲突，验证 Developer 在下游独立分支解决、提交合并并复测；未解决不能完成或部署。

预期：记录真实固定 commit / resultId，实际读取文件并校验 Git 祖先；只调整顺序、读取可变上游目录或修改数据库不能作为验收证据。

## 52.12 场景二十一：上游返工与旧成果（1.5）

1. A、B 成功后返工 A，验证 B 保留旧成果且提示过期，不静默替换、自动重跑或放行依赖过期成果的 C。
2. 用户要求 B 采用新版上游，核对新输入、实际代码、新修订工作区及旧工作区保留。
3. 原工作区存在额外未知修改，禁止覆盖；上游版本不一致、恢复和验收均有明确提示。

预期：升级依赖是明确的修订动作，源码、方案、结果和验收版本一致，不丢已有修改，不重复授权。

## 52.13 场景二十二：最终部署覆盖链中验收（1.5）

1. A、B 依次开发并部署，B 实际含 A 的成果；实际验收地址对应 B 的已验证版本。
2. 在该部署上分别验收 A 与 B；验收 A 不自动验收 B，也不要求重新部署 A 而覆盖 B。
3. 验证旧部署 ID、未包含的 Ticket、旧版上游、实际站点版本被替换、历史产物恢复时的拒绝条件。

预期：部署覆盖基于真实源码成果及固定输入版本，并复用现有实际地址验证；依赖关系或 HTTP 200 均不能替代成果与版本核对。

# 第十八部分：交给 Codex 的开发要求

## 53. 实施要求

请将本文档视为整个项目的正式产品需求和工程架构规格。

这是一个全新项目。

**不要假设存在任何已有代码、数据库、API、Agent 或基础设施。**

按照以下原则实施：

### 53.1 架构一致性

- 不得将多个项目合并到一个全局 Developer Queue。
- 不得让 Assistant 绕过 Scheduler 直接修改项目。
- 不得让 Monitor 执行开发。
- 不得让不同项目共享 Agent Thread。
- 不得让同一 Worktree 同时存在多个写入者。
- 不得把 Ticket 当成所有用户操作的唯一入口。
- 不得省略 Action 机制。
- 不得省略执行授权与 Plan 审批的区别。
- 不得将中断请求等同于执行已经停止。

### 53.2 Codex Runtime

先检查当前可用 Codex App Server 的实际协议和能力。

实现 Runtime Adapter 时：

- 使用真实存在的协议方法。
- 明确处理请求、响应和通知。
- 支持进程异常退出。
- 支持 Thread 恢复。
- 支持 Turn 中断。
- 支持事件订阅。
- 不将底层协议直接暴露给业务层。

### 53.3 工程质量

- TypeScript 严格模式。
- 使用 Zod 验证外部输入。
- 使用 Drizzle 管理数据库。
- 所有状态变化有明确的状态机。
- 重要操作有事务。
- 重要事件使用 Outbox。
- 执行操作有日志和审计记录。
- 关键模块编写自动化测试。
- 避免无必要的抽象和复杂依赖。

### 53.4 开发流程

请按以下顺序工作：

**第一步：架构拆解**

将本文档拆解为：

- 系统模块。
- 模块职责。
- 模块依赖关系。
- 数据库实体。
- API。
- Runtime 接口。
- 状态机。
- 关键时序流程。

**第二步：工程设计**

确定：

- Monorepo 结构。
- 数据库 Schema。
- Backend 模块结构。
- Frontend 路由与页面。
- Runtime Adapter 设计。
- Scheduler 设计。
- 错误处理机制。
- 测试策略。

将设计结果保存到 `docs/`。

**第三步：实施计划**

将整个项目拆成可以独立验证的开发阶段。

每个阶段必须有：

- 目标。
- 任务列表。
- 涉及模块。
- 验收标准。
- 测试要求。

**第四步：分阶段实现**

按照本文档的 M0 至 M7 逐步实现。

每完成一个阶段：

- 运行测试。
- 修复问题。
- 更新文档。
- 验证验收标准。
- 再进入下一阶段。

不要为了快速实现而一次性生成大量未经验证的代码。

**第五步：最终验收**

按照第十七部分的端到端场景（含 1.3 新增协作场景）逐项验证。

确保多项目隔离、Agent 协作、Ticket 生命周期、Action 执行、队列调度、中断恢复和 Git Worktree 都能正常工作。

## 54. MVP 优先级

虽然最终目标是完整实现本文档，但第一阶段应优先保证以下核心链路：

1. 创建项目并关联 Git 仓库。
2. 启动项目独立 Runtime。
3. 用户与 Project Assistant 对话。
4. Assistant 能读取项目。
5. Assistant 能提议 Ticket 草稿、展示创建选项，并创建 Action。
6. Monitor 能生成 Plan。
7. 用户能审批或直接授权。
8. Scheduler 能调度任务。
9. Developer 能通过 Worktree 修改代码。
10. Action 和 Ticket 能安全串行执行。
11. 用户能查看日志、Diff 和测试结果。

中断恢复、独立只读执行器、复杂的资源调度可以在基础链路稳定后完成。

但是在初始数据模型和接口设计中，必须为这些能力预留扩展空间。

---

# 最终产品定义

AI Development Workbench 是一个多项目、Agent 驱动、任务编排型的本地软件研发工作台。

用户通过 Project Assistant 与项目交流。

Assistant 根据用户意图执行普通问答、代码调查、正式需求创建或即时维护操作。

Monitor 负责正式研发需求分析和方案制定。

Developer Worker 负责实际开发和维护。

Project Scheduler 负责统一调度 Ticket 与 Action，保证项目内执行安全。

不同项目独立运行，可以并行开发；同一项目内通过工作区锁和调度机制避免并发写入。

Codex 提供 AI 执行能力，Workbench 提供完整的研发工作流管理能力。

**产品核心不是给 Codex 套一个聊天界面，而是建立一个以项目为单位、能够持续理解、规划、执行和管理软件研发工作的 Agent 系统。**
