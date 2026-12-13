# Runtime 启动故障与自动维护修复

## 原因

systemd 服务的 PATH 将 Node 安装目录放在 `~/.local/bin` 之前。该目录存在另一个同名 npm 工具 `codex`（版本输出为 `0.2.3`），不是 Codex CLI。工作台向它发送 `app-server --stdio`，进程直接以 0 退出，因此聊天和手动启动均报 `Codex Runtime 已退出 (0)`。

终端与此前真实模型冒烟使用的是 `~/.local/bin/codex`（`codex-cli 0.174.0`），未覆盖生产服务 PATH 的差异。

## 修复

- 安装服务时验证 CLI 身份并将绝对路径保存为 `WORKBENCH_CODEX_BIN=/home/ubuntu/.local/bin/codex`。
- 服务 PATH 优先使用 `~/.local/bin`，保留原有 Node 安装与其他同名程序，不卸载全局工具。
- Adapter 在初始化前执行版本检查；若命中其他程序，明确报告实际路径和版本，不再仅显示退出码。
- Backend 启动后自动准备 ACTIVE 项目的 Runtime；项目注册后由后台巡检自动启动，聊天也会确保 Runtime 就绪。
- 异常退出后按 1–30 秒退避重建；启动、停止操作去重，关闭 Backend 后停止自动维护。
- 不确定的执行任务继续保留 BLOCKED 和写入占用，恢复 Runtime 不自动重放开发任务。
- 移除项目页和 Agent 页的手动启动、停止与重启入口。Runtime 进程由 Backend 管理。

## 验证

- 25 项 Vitest 测试通过，新增同名 CLI 冲突、显式路径覆盖、自动启动、退避恢复、未知执行不重放及暂停项目不自动启动的测试。
- 2 项浏览器测试通过；注册项目后无需点击 Runtime 启动，页面无手动控制入口。
- 生产服务更新后，qingpu / yunji 的 Runtime 均自动进入 RUNNING；`/proc/<pid>/exe` 指向实际 Codex 0.174.0。
- 在 yunji 原对话发送标明诊断用途、禁止工具与文件操作的消息，实际回复为“连接正常”，状态 COMPLETED；未创建测试 Ticket 或 Action。
- 2026-12-08 02:19 UTC 验证 HTTPS 页面和 API 返回 200，WebSocket 已连接，无页面 JavaScript 异常。

原有失败消息保留供追溯，未修改用户仓库文件或删除历史记录。
