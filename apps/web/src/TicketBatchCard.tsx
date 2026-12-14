import { TicketNumber } from './TicketNumber';
import { RegressionScope } from './RegressionScope';
import { useState } from 'react';
import type { Message, TestScope } from '@workbench/shared';
import { RenderMarkdown } from './MarkdownContent';

export function TicketBatchCard({
  message,
  create,
  openTicket,
}: {
  message: Message;
  create: (authorized: boolean, scope: TestScope) => Promise<void>;
  openTicket: (id: string) => void;
}) {
  const batch = message.ticketDraftBatch!;
  const created = batch.tickets.every((t) => t.ticketId);
  const [pending, setPending] = useState(false);
  const [testScope, setTestScope] = useState<TestScope>('TARGETED');
  const submit = async (authorized: boolean) => {
    if (pending || created) return;
    setPending(true);
    try {
      await create(authorized, testScope);
    } finally {
      setPending(false);
    }
  };
  return (
    <section className="ticket-draft-card ticket-batch-card" aria-label="Ticket 草稿组">
      <div className="draft-caption">
        {created
          ? `已创建 ${batch.tickets.length} 个 Ticket`
          : `${batch.tickets.length} 个 Ticket 草稿`}
      </div>
      {batch.tickets.map((item) => (
        <article className="batch-ticket-item" key={item.key}>
          <h3>
            {item.key} · {item.title}
          </h3>
          <RenderMarkdown text={item.description} />
          <p className="draft-note">
            依赖：
            {item.dependsOn.length
              ? item.dependsOn
                  .map((key) => batch.tickets.find((t) => t.key === key)?.title ?? key)
                  .join('、')
              : '无'}
          </p>
          {item.ticketId && (
            <div className="draft-created">
              <TicketNumber id={item.ticketId} />
              <button className="button" onClick={() => openTicket(item.ticketId!)}>
                查看 Ticket
              </button>
            </div>
          )}
        </article>
      ))}
      {created ? (
        <p className="draft-note">
          {batch.executionAuthorization === 'AUTHORIZED'
            ? '全部已授权，依赖满足后自动开发。'
            : '全部仅创建并分析，开发需另行授权。'}
        </p>
      ) : (
        <>
          <p className="draft-note">
            点击后程序一次性创建全部 Ticket 及依赖。未授权时只分析方案；授权后按依赖自动执行。
          </p>
          <RegressionScope ticket value={testScope} onChange={setTestScope} disabled={pending} />
          <div className="draft-actions">
            <button
              className="button"
              disabled={pending || message.status !== 'COMPLETED'}
              onClick={() => void submit(false)}
            >
              创建全部 Ticket
            </button>
            <button
              className="button primary"
              disabled={pending || message.status !== 'COMPLETED'}
              onClick={() => void submit(true)}
            >
              创建全部 Ticket 并授权开发
            </button>
          </div>
          {message.status === 'RUNNING' && (
            <small className="muted">草稿整理中，完成后即可选择。</small>
          )}
          {message.status === 'FAILED' && (
            <small className="error-text">本次回复未完成，请让 Assistant 重新整理草稿。</small>
          )}
        </>
      )}
    </section>
  );
}
