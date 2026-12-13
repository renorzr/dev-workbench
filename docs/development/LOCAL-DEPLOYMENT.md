# 项目本地部署

需要验收运行环境的项目使用 `AUTO`（默认）；文档、库等无运行环境的项目可在设置中显式选择 `NONE`。项目配置路径默认是主仓库 `.workbench/deploy.json`，可在项目设置中调整。配置缺失或验证失败会保留部署失败记录，不能直接进入待验收。

用户可以在 Assistant 聊天要求创建、修改或修复配置和脚本。Assistant 创建 `MAINTENANCE` Action，队列执行者修改指定 Workspace，默认主仓库；无需研发 Ticket、Plan 或独立审批。纯部署已有 Ticket 使用 `workbench_deploy_ticket`；“修改配置并重新部署 T-xxx”使用 `workbench_create_action` 的 `deployAfterTicketId`，配置维护后由程序继续部署，不重复开发。

## 配置

```json
{
  "version": 1,
  "url": "https://example.awsdev.renorzr.top",
  "scripts": ["local-static-deploy.mjs"],
  "build": "npm run build && node \"$WORKBENCH_DEPLOY_SCRIPTS_DIR/local-static-deploy.mjs\" collect dist",
  "deploy": "node \"$WORKBENCH_DEPLOY_SCRIPTS_DIR/local-static-deploy.mjs\" publish /path/to/served-public",
  "verify": "node \"$WORKBENCH_DEPLOY_SCRIPTS_DIR/local-static-deploy.mjs\" verify",
  "rollback": "node \"$WORKBENCH_DEPLOY_SCRIPTS_DIR/local-static-deploy.mjs\" rollback /path/to/served-public",
  "versionPath": "/.workbench-deployment.json",
  "timeoutSeconds": 1800
}
```

`build`、`deploy`、`verify`、`url` 必填，`rollback` 可选。`timeoutSeconds` 是每条部署阶段命令的时限（1–14400 秒），不是 Codex Turn 的总时长或静默超时。静态发布模板见 [local-static-deploy.mjs](../templates/local-static-deploy.mjs)，复制到项目配置目录并加入 `scripts`。服务项目使用自身的构建、迁移、systemd / 容器更新及验证命令；服务应由独立进程管理器维护。

### 测试环境与文件进度

测试站点可以在 Ticket 的 `.workbench/deploy.json` 中将 `verify` 与 `rollback` 分别设为 JSON 布尔值 `false`。原有命令字符串继续有效，省略 `rollback` 时托管静态站点仍可回退入口。

- `verify: false` 跳过验证命令及工作台的页面、版本标识 HTTP 请求。此时 READY 表示发布成功，实际网址的可用性未经核实。托管静态站点仍在本地检查清单、文件哈希及版本归属。
- `rollback: false` 关闭失败或中断后的回退命令及静态入口回退。发布前失败时原入口可能仍在使用。若两项均关闭，部署报错直接记录失败，工作台不会自动启动 AI 修复。无法确认完成的中断发布需重新部署。
- 配方仍须自行移除脚本内部的备份、回滚日志和网络请求。历史产物继续沿用各自冻结的配方。
- 构建或发布脚本可分批向标准输出写入以下格式的独立行，以换行结束。计数从 0 到正整数总数，标签最多 60 个字符。工作台显示当前阶段、耗时和文件进度。无效记录仅作为日志，成功与否仍取决于命令退出状态及配方要求的检查。

```text
WORKBENCH_PROGRESS {"completed":100,"total":14431,"label":"发布文件"}
```

每次部署从 Ticket 固定成果读取配置，将 `scripts` 中相对配置目录的文件复制到独立产物目录，并记录内容哈希。进行中的部署保持冻结版本，后续部署使用新配置；不会从 Ticket 的旧 Base Commit 读取过期配置。脚本以 `WORKBENCH_DEPLOY_SCRIPTS_DIR` 定位其冻结副本，项目命令的工作目录是待部署的 Ticket Workspace。

| 环境变量 | 用途 |
| --- | --- |
| `WORKBENCH_PROJECT_ID` / `WORKBENCH_TICKET_ID` | 部署所属项目和 Ticket |
| `WORKBENCH_JOB_ID` / `WORKBENCH_RUN_ID` | 当前执行的 Job / Run |
| `WORKBENCH_DEPLOYMENT_ID` | 本次部署 ID |
| `WORKBENCH_SOURCE_DIR` | 构建来源 Workspace |
| `WORKBENCH_ARTIFACT_DIR` | 本次持久化产物目录 |
| `WORKBENCH_DEPLOY_SCRIPTS_DIR` | 冻结后的项目脚本目录 |
| `WORKBENCH_DEPLOYMENT_MANIFEST` | Backend 生成的版本标识 JSON 文件 |
| `WORKBENCH_PREVIOUS_DEPLOYMENT_ID` / `WORKBENCH_PREVIOUS_ARTIFACT_DIR` | 上个已验证版本，首次部署为空 |
| `WORKBENCH_DEPLOY_URL` | 真实验收 URL |

`deploy` 必须将版本标识发布到 `versionPath`。启用站点验证时，Backend 在项目 `verify` 命令成功后，独立请求页面和版本标识，匹配部署、项目、Ticket、Run、源码及配置哈希，才能记录 READY。项目 `verify` 负责必要的应用健康、关键接口 / 资源检查。静态模板会比较实际页面和全部本地构建资源的 SHA-256。

## 执行、恢复与历史

自动部署保留原 Ticket Job 及项目写入占用；纯重新部署以程序执行的维护 Action 入队，复用既有工作区，运行日志进入关联 Run。`deployments` 表记录阶段、命令进程身份、来源快照、配置版本和结果。产物位于 `artifacts/deployments/<id>/`，包含冻结配置 / 脚本、版本标识、日志及项目产物。保留这些目录以支持历史版本和回退。

程序先构建，再发布、验证。失败保存现场；发布 / 验证失败时按项目配置回退，不能确认进程停止时保留占用。代码构建与部署错误可在原 Job 内继续诊断，配置缺失则明确提示通过维护 Action 修复。部署失败后可重试部署阶段，无需重新开发。用户取消、暂停和撤销开发授权仍有效。

Backend 重启先核对并停止记录的进程组。构建中断时核对源码快照后继续构建；启用验证时，发布或验证中断后先验证现有站点，避免重复迁移 / 发布。无法验证时保留错误并执行可用的回退，不盲目重放有副作用的步骤。自动恢复最多三次。

每项目可复用固定地址，`projects.current_deployment_id` 指向当前已发布的部署。Ticket 显示当前地址是否仍提供自己的版本，验收入口附带部署 ID 查询参数以避免旧入口缓存。部署脚本也应保持入口可重新验证、版本化资源和旧资源可用；静态模板先发布资源，最后切换入口与标识。后续部署覆盖地址后，可重新部署历史 Ticket 的已有工作区；不会自动合并不同 Ticket 的源码变更。

“重新部署此 Ticket”会重新构建现有工作区；“部署此历史产物”直接使用保存的产物与冻结配置，跳过构建和模型调用，并记录 restoredFromId。失败或中断后会核对实际版本；不能确认恢复了旧站点时清除当前部署指针，避免将已变更的地址误标为旧版本可验收。验收使用与成果关联的部署记录。

## API

- `GET /api/projects/:projectId/deployment-config`：读取并校验项目配置。
- `GET /api/projects/:projectId/deployments`：项目部署历史。
- `GET /api/tickets/:id/deployments`：Ticket 部署记录及所属 Job 状态。
- `POST /api/tickets/:id/deploy`：幂等创建已有成果的部署维护 Action。
- `POST /api/deployments/:id/activate`：恢复已验证通过的历史产物，跳过重新构建。
- 已有 Job 中断 / 恢复接口作用于部署进程，确认结束后才释放写入占用。

这些接口复用既有单用户访问、目标归属与队列校验，不增加运行时审批。实际项目接入与验证证据见 ACCEPTANCE.md。
