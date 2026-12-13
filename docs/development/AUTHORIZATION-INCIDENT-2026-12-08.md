# Ticket 创建被误判为执行授权

后续交互已更新：Assistant 只生成草稿，由用户点击创建选项；下面记录的是此前故障和当时的处理。当前设计见 [Ticket 草稿流程](../architecture/TICKET-DRAFT-FLOW.md)。

用户只描述了 Bug，Assistant 却向创建工具传入 AUTHORIZED，Backend 直接采用，Monitor 方案生成后因此自动批准并开始开发。这是授权入口的缺陷：模型给出的执行标记没有关联用户明确授权证据。

## 处理

- 先撤回受影响 Ticket 的授权，等待 Turn 和 Runtime 停止确认；写入锁已释放，Worktree、未提交改动和 Run 历史保留。
- Ticket 返回 AWAITING_APPROVAL，方案返回 PENDING_APPROVAL，原执行 Job 取消；用户点击授权前不再自动执行。
- 之后明确授权继续开发时，复用已有 Worktree，并保留前一个 Run 的中断上下文。

## 代码修复

- Assistant 创建工具的 Schema 不再包含 executionAuthorization。
- 每个 Assistant Run 绑定本轮真实 user message ID；Backend 从该原话判定明确开发指令，忽略模型自报的授权字段，不沿用历史消息的授权。
- 普通 Bug、创建 Ticket、功能描述、引用、疑问和条件性表述默认 REQUIRES_APPROVAL。自然语言指令无法明确识别时等待页面点击，不推断授权。
- 页面明确勾选直接授权、以及方案页点击批准仍表示用户授权；不新增范围配置或逐条命令审批。

## 验证

48 项测试通过，包括用户原始 Bug 描述、模型传入错误授权、历史授权不外溢、明确授权识别、点击授权后入队，以及撤销正在执行的授权后退回方案并保留工作区。生产构建和 2 项浏览器测试通过。
