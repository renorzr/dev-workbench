import { createInterface } from 'node:readline';
const send = (x) => process.stdout.write(JSON.stringify(x) + '\n');
const turns = new Map();
let n = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line),
    p = m.params ?? {};
  if (m.method === 'initialize') return send({ id: m.id, result: { platformOs: 'linux' } });
  if (m.method === 'initialized') return;
  if (m.method === 'model/list')
    return send({
      id: m.id,
      result: {
        data: [
          { model: 'capable', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
          { model: 'limited', supportedReasoningEfforts: [] },
        ],
      },
    });
  if (['thread/start', 'thread/resume'].includes(m.method))
    return send({
      id: m.id,
      result: { model: p.model ?? 'capable', thread: { id: p.threadId ?? `thread-${++n}` } },
    });
  if (m.method === 'thread/backgroundTerminals/list')
    return send({ id: m.id, result: { data: [], nextCursor: null } });
  if (m.method === 'turn/start') {
    const turnId = `turn-${++n}`,
      threadId = p.threadId,
      text = p.input[0].text;
    send({ id: m.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    const timer = setTimeout(
      () => {
        const output = p.outputSchema
          ? JSON.stringify({
              summary: '可控方案',
              steps: ['修改示例文件', '运行测试'],
              risks: [],
              affectedFiles: ['README.md'],
            })
          : '真实协议测试输出';
        send({ method: 'item/agentMessage/delta', params: { threadId, turnId, delta: output } });
        send({
          method: 'item/completed',
          params: { threadId, turnId, item: { type: 'agentMessage', text: output } },
        });
        send({
          method: 'turn/completed',
          params: { threadId, turn: { id: turnId, status: 'completed', error: null } },
        });
        turns.delete(threadId);
      },
      text.includes('WAIT') ? 20000 : 30,
    );
    turns.set(threadId, { timer, turnId });
    if (text === 'WAIT_FLOOD') {
      for (let i = 0; i < 12000; i++)
        send({
          method: 'item/agentMessage/delta',
          params: { threadId, turnId, itemId: 'report', delta: '                    \n\n' },
        });
    }
    return;
  }
  if (m.method === 'turn/interrupt') {
    send({ id: m.id, result: {} });
    const t = turns.get(p.threadId);
    if (t) {
      clearTimeout(t.timer);
      setTimeout(
        () =>
          send({
            method: 'turn/completed',
            params: {
              threadId: p.threadId,
              turn: { id: t.turnId, status: 'interrupted', error: null },
            },
          }),
        100,
      );
      turns.delete(p.threadId);
    }
    return;
  }
});
