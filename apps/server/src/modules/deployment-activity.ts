import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { processStart } from '@workbench/runtime-adapter';

// Expose tool and step names only. Never ship raw argv, paths or shell bodies in snapshots.
export function stepLabel(argv: string[]) {
  const tool = basename(argv[0] ?? '');
  const npm = /^(npm|pnpm|yarn) (?:run )?([\w:.-]{1,60})$/.exec(tool.trim());
  if (npm) return npm[0];
  if (
    ['npm', 'pnpm', 'yarn'].includes(tool) &&
    ['run', 'ci', 'install', 'test', 'build'].includes(argv[1] ?? '')
  ) {
    const script = argv[1] === 'run' && /^[\w:.-]{1,60}$/.test(argv[2] ?? '') ? argv[2] : '';
    return [tool, argv[1], script].filter(Boolean).join(' ');
  }
  if (!/^(?:node|python[\d.]*|bun|deno)$/.test(tool)) return;
  const name = basename(argv[1] ?? '');
  if (/^vite(?:\.js)?$/.test(name) && argv[2] === 'build') return 'Vite 构建';
  if (/^[\w.-]{1,64}\.(?:[cm]?js|py|ts)$/.test(name)) {
    if (name === 'run-checks.mjs' && /^[\w-]{1,32}$/.test(argv[2] ?? ''))
      return name + ' ' + argv[2];
    return name;
  }
}

// Bounded sampling of this command's descendants; a short-lived process can disappear at any time.
export async function currentSteps(pid: number, identity: string) {
  if ((await processStart(pid)) !== identity) return [];
  const tasks = [pid],
    labels = new Set<string>();
  for (let i = 0; i < tasks.length && i < 24; i++) {
    const proc = '/proc/' + tasks[i];
    try {
      const stat = await readFile(proc + '/stat', 'utf8');
      if (Number(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[2]) !== pid) continue;
      const children = await readFile(proc + '/task/' + tasks[i] + '/children', 'utf8');
      for (const id of children.trim().split(/\s+/)) {
        if (tasks.length >= 24) break;
        if (/^\d+$/.test(id)) tasks.push(Number(id));
      }
      const label = stepLabel((await readFile(proc + '/cmdline', 'utf8')).split('\0', 3));
      if (label) labels.add(label);
    } catch {
      /* No process inspection on unsupported hosts. */
    }
  }
  return [...labels].slice(-3);
}

// Keep only bounded, recognisable milestones. Arbitrary output stays in the execution log.
export function milestones(output: string) {
  return output
    .slice(-4096)
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter((s) =>
      /^(?:[\w./-]{1,90}: \d+(?:\.\d+)?s|(?:✓ )?\d+ modules transformed\.|(?:✓ )?built in [\d.]+(?:s|ms)|(?:added|updated) \d+ packages in [\d.]+[ms]+|(?:transforming|rendering chunks|computing gzip size)\.{3})$/.test(
        s,
      ),
    )
    .slice(-3);
}
