import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';

const progress = z
  .object({
    completed: z.number().int().nonnegative(),
    total: z.number().int().positive(),
    label: z.string().trim().min(1).max(60),
  })
  .refine((p) => p.completed <= p.total);
export type FileProgress = z.infer<typeof progress>;

// Only standalone, bounded stdout records affect progress. Ordinary build output
// and malformed records stay in the log and never determine success.
export function progressReader(receive: (value: FileProgress) => void) {
  const decoder = new StringDecoder('utf8');
  const prefix = 'WORKBENCH_PROGRESS ';
  let pending = '';
  return (chunk: Buffer) => {
    const lines = (pending + decoder.write(chunk)).split('\n');
    pending = lines.pop()!.slice(0, 1025);
    for (const line of lines) {
      if (line.length > 1024 || !line.startsWith(prefix)) continue;
      try {
        const parsed = progress.safeParse(JSON.parse(line.slice(prefix.length)));
        if (parsed.success) receive(parsed.data);
      } catch {
        /* Malformed JSON is ordinary output. */
      }
    }
  };
}
