import { TicketNumber, ticketNumber } from './TicketNumber';
import { useEffect, useRef, useState } from 'react';
import type { Ticket } from '@workbench/shared';

const statusLabels: Record<string, string> = {
  AWAITING_APPROVAL: '待批准',
  BLOCKED: '需处理',
  REVIEW: '待验收',
};

export function ProjectStatus({
  running,
  queued,
  tickets,
  openTickets,
  openTicket,
}: {
  running: number;
  queued: number;
  tickets: Ticket[];
  openTickets: () => void;
  openTicket: (id: string) => void;
}) {
  const row = useRef<HTMLElement>(null);
  const [capacity, setCapacity] = useState(0);
  useEffect(() => {
    const element = row.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      const cardWidth = Number.parseFloat(style.getPropertyValue('--ticket-card-width'));
      const gap = Number.parseFloat(style.columnGap) || 0;
      setCapacity(
        Math.max(0, Math.floor((element.getBoundingClientRect().width + gap) / (cardWidth + gap))),
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      <div className="project-counts" role="group" aria-label="项目任务统计">
        <div>
          <span>正在执行</span>
          <strong>{running}</strong>
        </div>
        <div>
          <span>队列等待</span>
          <strong>{queued}</strong>
        </div>
        <button type="button" onClick={openTickets}>
          <span>待处理</span>
          <strong className={tickets.length ? 'amber-text' : ''}>{tickets.length}</strong>
        </button>
      </div>
      <nav
        ref={row}
        className="project-attention-tickets"
        aria-label="待处理 Tickets"
        aria-hidden={!tickets.length || !capacity}
      >
        {tickets.slice(0, capacity).map((ticket) => (
          <div
            key={ticket.id}
            className={`project-attention-ticket attention-${ticket.status.toLowerCase()} ticket-clickable`}
            title={ticket.title}
          >
            <button
              type="button"
              className="ticket-open-hit-area"
              aria-label={`打开 ${ticketNumber(ticket.id)} ${ticket.title}`}
              onClick={() => openTicket(ticket.id)}
            />
            <span className="project-attention-meta">
              <TicketNumber id={ticket.id} />
              <span>{statusLabels[ticket.status] ?? ticket.status}</span>
            </span>
            <strong>{ticket.title}</strong>
          </div>
        ))}
      </nav>
    </>
  );
}
