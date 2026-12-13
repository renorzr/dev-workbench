# Ticket 草稿与点击创建

2026-12-08 更新；对应 SPEC 1.2，替代通过聊天措辞自动授予执行授权的设计。

## 交互

Assistant 讨论需求后，调用 `workbench_propose_ticket` 保存简短标题和描述。标题最多 120 字符，描述最多 2000 字符，建议 2–4 句说明问题、目标和验收要点。草稿嵌入当前 Assistant 消息，不是正式 Ticket。

聊天卡片显示内容和两个按钮：

- **创建 Ticket**：直接程序创建 REQUIRES_APPROVAL Ticket；Monitor 分析后等待用户在 Ticket 页面授权。
- **创建 Ticket 并授权开发**：直接程序创建 AUTHORIZED Ticket；Monitor 生成方案后自动批准当前方案并入队。

点击不再询问 Assistant，不要求模型决定创建、不重新生成 Ticket 内容。Monitor 的后续分析仍使用模型，与“由程序创建 Ticket”是两个步骤。聊天中的“直接做”等措辞不再跳过点击。

## 持久化与接口

messages.ticket_draft 使用 JSON 保存 id、title、description、ticketId、executionAuthorization。正式创建前后均保留卡片；刷新和 Backend 重启不丢失。

Assistant Run 内部关联回复消息 ID，模型只能给自己的当前回复整理草稿。草稿整理完成前按钮不可用；失败回复不允许创建。

```http
POST /api/conversations/:id/messages/:messageId/ticket
Content-Type: application/json

{
  "draftId": "...",
  "executionAuthorization": "REQUIRES_APPROVAL"
}
```

用户点击另一选项时 executionAuthorization 为 AUTHORIZED。API 不接受重写标题或描述；使用已保存且已展示的内容。校验消息归属、角色、完成状态和草稿 ID。

同一 immediate SQLite 事务中检查草稿是否已经使用、创建 Ticket、回填 ticketId 和选择、写入业务事件与 Outbox。重复请求返回原 Ticket，不重复创建、不因第二次点击改变授权。事务提交后才通知 Monitor 分析。

已有持久 Thread 的旧工具 `workbench_create_ticket` 暂时兼容为“保存草稿”，也不能创建 Ticket。新 Thread 仅提供 propose 工具。此前的自然语言授权判断模块已移除。

手动创建表单仍由用户明确提交。必要运行时问题的 INTERACTION Ticket 为内部交互记录，不属于本流程的正式研发需求，不进入开发队列。

## 验证

测试覆盖：新旧工具均只生成草稿、直接开发措辞或模型 AUTHORIZED 字段不能创建任务、点击直接使用保存内容、两种授权方式、重复点击不重复或升级授权、消息归属、失败和未完成草稿拒绝创建、刷新保留状态，以及浏览器中的两个按钮完整流程。
