# 本机运行与访问

## 当前应用服务

- 工作目录：`/home/ubuntu/dev-workbench`。
- systemd 用户服务：`dev-workbench.service`。
- unit：`~/.config/systemd/user/dev-workbench.service`。
- Node：`/home/ubuntu/.nvm/versions/node/v24.19.0/bin/node`。
- 监听：`127.0.0.1:4310`，仅公开编译后的 Web 静态文件与指定 API。
- 数据库：`data/workbench.db`；Backend 实例锁：`data/backend.lock`。
- 服务环境：`data/service.env`；访问令牌：`data/access-token`，均为仅当前用户可读。
- Codex CLI 固定为 `WORKBENCH_CODEX_BIN=/home/ubuntu/.local/bin/codex`；不能把 Node 安装目录里的另一个同名 npm 工具当作 Codex CLI。
- 日志：`journalctl --user -u dev-workbench.service`；项目 Codex stderr：`logs/<projectId>/runtime.log`。
- 服务入口：`/usr/bin/aa-exec -p dev-workbench-codex -- node dist/server/index.js`。源码策略位于 `deploy/dev-workbench-codex.apparmor`，安装到 `/etc/apparmor.d/dev-workbench-codex` 后由 AppArmor 加载；子进程自动继承该配置。

```bash
systemctl --user status dev-workbench.service
systemctl --user restart dev-workbench.service
systemctl --user stop dev-workbench.service
```

修改应用源码后先运行 `pnpm build` 再重启。Ticket 和独立维护 Agent 强制使用 workspace-write，主项目文件只读，只允许当前工作区及共享 Git 元数据写入，并保留网络访问；即使项目 Runtime 配置完整本机访问也不能扩大此范围。明确指向主工作区的项目级维护沿用项目设置。项目应用内部 Codex 仍按其原有的 workspace-write / read-only 等设置运行。

宿主机的 AppArmor 默认限制未授权进程创建用户命名空间，曾造成 bwrap 的 uid_map / loopback 初始化失败。工作台启动时进入专用 `dev-workbench-codex` profile，给自身及其子进程补齐 `userns` 许可；不修改全局 sysctl，也不关闭项目应用的 Codex 沙箱。该 profile 使用命名入口，无可执行文件自动绑定，不改变其他宿主机进程或氢噗正式服务的配置。普通项目测试直接沿用现有入口。

`node scripts/install-service.mjs` 自动校验策略、使用 `sudo -n` 安装和加载它，并检查用户命名空间能否创建，再生成带 aa-exec 的 user service。机器需安装 AppArmor 工具、bubblewrap、util-linux，并具有安装这一项目策略的管理员权限。配置缺失会明确报错，不静默退回无沙箱执行。

更新启动配置前检查运行中的 Job / Run，空闲时再重启。可用 `/proc/<MainPID>/attr/current` 和子进程的同名文件确认标签为 `dev-workbench-codex (unconfined)`；这里的 `unconfined` 表示该命名策略保留普通本机文件访问，只补充用户命名空间许可，实际命令沙箱限制仍由 Codex/bwrap 实施。

项目 Runtime 由 Backend 自动启动、巡检并退避重连；用户无需管理进程。服务重启和恢复 Runtime 不自动重放状态不确定的开发任务。上述 systemd 命令仅用于应用服务维护，不属于日常使用流程。

## HTTPS 入口

域名：`https://workbench-local.awsdev.renorzr.top/`。

- 现有 HAProxy 在 `172.31.21.206:443` 接收 TLS。为本项目增加一条独立 SNI 规则，转发至共享 Caddy 的 `127.0.0.1:443`。
- HAProxy 配置：`/etc/haproxy/haproxy.cfg`。专用规则：`use_backend webssh_caddy if { req.ssl_sni -i workbench-local.awsdev.renorzr.top }`。
- 专用 Caddy 配置：`/etc/caddy/dev-workbench.caddy`。
- 主配置 `/etc/caddy/Caddyfile` 仅新增 import，保留已有站点。
- TLS 使用现有 ACME tls-alpn-01 方式，反向代理至 `127.0.0.1:4310`。
- 远程 API / WebSocket 使用访问令牌。首个链接通过 `#access=...` 登录，浏览器随后清除片段并使用 HttpOnly / Secure Cookie；不会将令牌写入请求 URL。
- 访问基础域名也可手动输入 `data/access-token` 中的令牌。本机 loopback 无需登录。

本次网页不包含图片、音频或视频素材服务，无媒体 Range 验证事项。

## 检查

```bash
curl https://workbench-local.awsdev.renorzr.top/
curl http://127.0.0.1:4310/api/health
node scripts/verify-preview.mjs
```

浏览器验证结果：`artifacts/preview-verification.json`；截图：`artifacts/browser/`。验证脚本不输出令牌。

## 关闭与清理

当前服务是应用本身，预览期间保持运行。用户明确不再需要该访问入口时，移除专用路由；保留源码、数据库、正式 Worktree 和其他项目服务。

1. 若也不需要应用运行，执行 `systemctl --user disable --now dev-workbench.service`；移除本项目 unit 后执行 `systemctl --user daemon-reload`。
2. 删除 `/etc/caddy/dev-workbench.caddy` 及主 Caddyfile 中对应 import，先 `caddy validate --config /etc/caddy/Caddyfile`，再 reload Caddy。
3. 只删除上述本项目 HAProxy SNI 规则，先 `haproxy -c -f /etc/haproxy/haproxy.cfg`，再 reload HAProxy。
4. 确认专用服务停止、4310 端口释放，且域名不再路由到应用。共享 Caddy 和 HAProxy 继续运行。
5. `artifacts/browser` 等验收临时截图可删除；不要以“预览清理”为由删除 `data`、源码或任务 Worktree。

彻底卸载工作台且专用服务及其子进程均已停止后，可执行 `sudo apparmor_parser -R /etc/apparmor.d/dev-workbench-codex` 并移除该策略文件。只撤除网页入口时保留运行所需的策略；其他项目的 AppArmor profile 不属于工作台清理范围。

如只撤除外部预览，保留本机应用服务。重新生成访问令牌时同时更新 `data/service.env` 并重启服务，原浏览器需要重新登录。
