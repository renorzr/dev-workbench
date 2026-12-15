import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

export const ticketNumber = (id: string) => `T-${id.slice(0, 8).toUpperCase()}`;

export function TicketNumberCopy({ id }: { id: string }) {
  return <NumberCopy number={ticketNumber(id)} />;
}

function NumberCopy({ number }: { number: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'error'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const label =
    state === 'copied'
      ? `已复制 ${number}`
      : state === 'error'
        ? '复制失败，请重试'
        : `复制 ${number}`;
  return (
    <>
      <button
        type="button"
        className="ticket-number-copy"
        data-state={state}
        aria-label={`复制 ${number}`}
        title={label}
        onClick={async (event) => {
          event.preventDefault();
          event.stopPropagation();
          clearTimeout(timer.current);
          try {
            await navigator.clipboard.writeText(number);
            setState('copied');
          } catch {
            setState('error');
          }
          timer.current = setTimeout(() => setState('idle'), 1800);
        }}
      >
        {state === 'copied' ? <Check size={13} /> : <Copy size={13} />}
      </button>
      <span className="ticket-copy-feedback" role="status">
        {state !== 'idle' ? label : ''}
      </span>
    </>
  );
}

export function TicketNumber({ id }: { id: string }) {
  return (
    <span className="ticket-number">
      <code>{ticketNumber(id)}</code>
      <TicketNumberCopy id={id} />
    </span>
  );
}

export function ActionNumber({ id, href }: { id: string; href?: string }) {
  const number = `A-${id.slice(0, 8).toUpperCase()}`;
  return (
    <span className="ticket-number">
      {href ? <a href={href}>{number}</a> : <code>{number}</code>}
      <NumberCopy key={number} number={number} />
    </span>
  );
}
