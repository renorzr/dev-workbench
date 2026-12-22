import { CodexRuntime } from '@workbench/runtime-adapter';
import { it, expect } from 'vitest';
import { mkdtemp, rm, readFile, mkdir, writeFile, symlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { repo } from './helpers.js';
import { addWorktree, git } from '../apps/server/src/infrastructure/git.js';
import { DockerWorkers, projectSecretMounts } from '../apps/server/src/modules/docker-workers.js';
import { docker } from '../apps/server/src/modules/docker-resources.js';
it('shares only a project secret directory and preserves workspace overrides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb-credentials-'));
  try {
    const repository = await repo(root),
      workspace = join(root, 'ticket');
    await addWorktree(repository, workspace, 'workbench/ticket', 'main');
    const source = join(repository, '.secrets'),
      target = join(workspace, '.secrets');
    const mounts = (readOnly = false) =>
      projectSecretMounts({ repo: repository, workspace, readOnly });
    expect(await mounts()).toEqual([]);
    await symlink(root, source);
    expect(await mounts()).toEqual([]);
    await rm(source);
    await mkdir(source);
    await writeFile(join(source, 'voice.key'), 'test-only');
    const primary = ['--mount', 'type=bind,src=' + source + ',dst=' + source + ',readonly'];
    expect(await mounts()).toEqual(primary);
    await writeFile(join(workspace, '.gitignore'), '/.secrets/\n');
    expect(await mounts(true)).toEqual([]);
    await symlink(source, target);
    expect(await mounts()).toEqual(primary);
    await rm(target);
    expect(await mounts()).toEqual([
      ...primary,
      '--mount',
      'type=bind,src=' + source + ',dst=' + target + ',readonly',
    ]);
    expect(await readdir(target)).toEqual([]);
    await writeFile(join(target, 'local.key'), 'local');
    expect(await mounts()).toEqual(primary);
    expect(await readFile(join(target, 'local.key'), 'utf8')).toBe('local');
    await git(workspace, ['add', '-f', '.secrets/local.key']);
    await rm(join(target, 'local.key'));
    expect(await mounts()).toEqual(primary);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.runIf(process.env.WB_DOCKER_TEST === '1')(
  'runs isolated Codex app servers and serializes heavy slots',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-test-'));
    const project = randomUUID(),
      repository = await repo(root);
    const workers = new DockerWorkers(root, () => {});
    const host = process.env.WB_DOCKER_LOGIN === '1' ? new CodexRuntime({ cwd: root }) : undefined;
    let custom = '';
    const start = async (image = 'dev-workbench/developer:1') => {
      const ticket = randomUUID(),
        job = randomUUID(),
        workspace = join(root, 'workspaces', project, ticket);
      const branch = 'workbench/ticket-' + ticket.slice(0, 8);
      await addWorktree(repository, workspace, branch, 'main');
      const runtime = await workers.start(
        {
          job,
          workspace,
          repo: repository,
          branch,
          defaultBranch: 'main',
          resultIds: [],
          runId: randomUUID(),
          project,
          ticket,
          image,
          materials: [],
        },
        host,
      );
      if (!(runtime instanceof CodexRuntime)) throw Error('expected Codex app server');
      if (host)
        expect(
          (
            (await runtime.request('account/read', { refreshToken: false })).account as {
              type: string;
            }
          )?.type,
        ).toBe('chatgpt');
      const data = await runtime.request('thread/start', {
        cwd: workspace,
        ephemeral: true,
        sandbox: 'danger-full-access',
        approvalPolicy: 'never',
      });
      expect(data.thread).toBeTruthy();
      return { job, id: workers.running.get(job)!.id, workspace };
    };
    try {
      await host?.start();
      await mkdir(join(repository, '.workbench'), { recursive: true });
      await writeFile(
        join(repository, '.workbench', 'Dockerfile'),
        'FROM dev-workbench/developer:1\nENV WB_CUSTOM=ready\n',
      );
      const a = await start(),
        b = await start('Dockerfile');
      custom = await docker(['inspect', '-f', '{{.Config.Image}}', b.id]);
      expect(await docker(['exec', b.id, 'printenv', 'WB_CUSTOM'])).toBe('ready');
      const shell = (id: string, cmd: string) => docker(['exec', id, 'sh', '-ec', cmd]);
      expect(await shell(a.id, 'git status --porcelain && git branch --show-current')).toContain(
        'workbench/',
      );
      await shell(
        a.id,
        'echo local > only-a && test ! -e /var/run/docker.sock && test ! -e /home/ubuntu/.codex/auth.json && test -w /workbench-git/HEAD && test ! -w /workbench-objects && test ! -e ' +
          b.workspace,
      );
      expect(await readFile(join(a.workspace, 'only-a'), 'utf8')).toContain('local');
      expect(await shell(b.id, 'git status --porcelain')).toBe('');
      await workers.resources.request(a.job, 'heavy');
      expect(await workers.resources.request(b.job, 'heavy', '全量构建')).toContain('等待');
      expect(await docker(['inspect', '-f', '{{.State.Paused}}', b.id])).toBe('false');
      expect(
        await shell(
          b.id,
          'mkdir -p qa/chromium && ls -d qa/chromium && cat /sys/fs/cgroup/memory.max',
        ),
      ).toBe('qa/chromium\n2147483648');
      await workers.resources.refresh(b.job);
      expect(workers.resources.info(b.job)?.currentMiB).toBeGreaterThan(0);
      const waiting = workers.resources.request(b.job, 'wait');
      await workers.stop(a.job);
      expect(await waiting).toContain('已分配');
      expect(await shell(b.id, 'cat /sys/fs/cgroup/memory.max')).toBe(String(7 * 1024 ** 3));
      await workers.resources.request(b.job, 'release');
      expect(await shell(b.id, 'cat /sys/fs/cgroup/memory.max')).toBe(String(2 * 1024 ** 3));
    } finally {
      await host?.stop();
      await workers.close();
      if (custom.startsWith('dev-workbench/project:')) await docker(['image', 'rm', custom]);
      await rm(root, { recursive: true, force: true });
    }
  },
  120000,
);

it.runIf(process.env.WB_DOCKER_TEST === '1')(
  'resumes real merge stages, imports only the Ticket branch and supports private rebase',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-git-'));
    const project = randomUUID(),
      ticket = randomUUID(),
      job = randomUUID(),
      result = randomUUID();
    const repository = await repo(root),
      workspace = join(root, 'workspaces', project, ticket);
    const branch = 'workbench/ticket-' + ticket.slice(0, 8);
    const workers = new DockerWorkers(root, () => {});
    const host = (...args: string[]) => git(workspace, args);
    const main = (...args: string[]) => git(repository, args);
    const start = async (readOnly = false) => {
      await workers.start({
        project,
        job,
        ticket,
        runId: randomUUID(),
        repo: repository,
        workspace,
        branch,
        defaultBranch: 'main',
        resultIds: [result],
        image: 'dev-workbench/developer:1',
        materials: [],
        readOnly,
      });
      const id = workers.running.get(job)!.id;
      return (command: string) => docker(['exec', id, 'sh', '-ec', command]);
    };
    try {
      await writeFile(join(repository, '.gitignore'), '/.secrets/\n');
      await main('add', '.gitignore');
      await main('commit', '-m', 'Ignore local credentials');
      await mkdir(join(repository, '.secrets'));
      await writeFile(join(repository, '.secrets/voice.key'), 'fixture', { mode: 0o600 });
      await addWorktree(repository, workspace, branch, 'main');
      await writeFile(join(workspace, 'README.md'), 'ticket\n');
      await host('commit', '-am', 'ticket');
      const base = await host('rev-parse', 'HEAD');
      await main('update-ref', 'refs/workbench/results/' + result, base);
      await writeFile(join(repository, 'README.md'), 'main\n');
      await main('commit', '-am', 'main change');
      const upstream = await main('rev-parse', 'HEAD');
      await expect(host('merge', 'main')).rejects.toThrow();
      const stages = await host('ls-files', '-u');
      expect(stages.split('\n')).toHaveLength(3);
      let sh = await start();
      await sh(
        'test -s .secrets/voice.key && test ! -w .secrets/voice.key && test -r ' +
          repository +
          '/.secrets/voice.key && test ! -e ' +
          repository +
          '/README.md',
      );
      expect(await readdir(join(workspace, '.secrets'))).toEqual([]);
      expect(await sh('git ls-files -u')).toBe(stages);
      expect(await sh('git rev-parse MERGE_HEAD')).toBe(upstream);
      expect(await sh('git rev-parse refs/workbench/results/' + result)).toBe(base);
      await expect(workers.collect(job)).rejects.toThrow('未完成');
      await sh('echo resolved > README.md; git add README.md');
      await workers.stop(job);
      expect(await host('ls-files', '-u')).toBe(stages);
      sh = await start();
      expect(await sh('git ls-files -u')).toBe('');
      expect(await sh('git rev-parse MERGE_HEAD')).toBe(upstream);
      await sh(
        'git commit -m "resolve README"; git branch -f main HEAD; git config core.hooksPath /tmp/untrusted',
      );
      const tip = await sh('git rev-parse HEAD');
      await workers.collect(job);
      await workers.stop(job);
      expect(await main('rev-parse', 'main')).toBe(upstream);
      expect(await main('status', '--porcelain')).toBe('');
      expect(await host('rev-parse', 'HEAD')).toBe(tip);
      expect(await host('log', '-1', '--format=%P')).toBe(base + ' ' + upstream);
      expect(await host('status', '--porcelain')).toBe('');
      await expect(host('rev-parse', '--verify', 'MERGE_HEAD')).rejects.toThrow();
      await expect(host('config', '--local', '--get', 'core.hooksPath')).rejects.toThrow();
      sh = await start(true);
      await sh('test ! -e .secrets/voice.key && test ! -e ' + repository + '/.secrets/voice.key');
      await sh(
        'test ! -w /workbench-git/HEAD && test ! -w README.md && test ! -w /workbench-objects',
      );
      await workers.stop(job);
      await writeFile(join(repository, 'upstream.txt'), 'upstream');
      await main('add', 'upstream.txt');
      await main('commit', '-m', 'advance main');
      const latest = await main('rev-parse', 'HEAD');
      sh = await start();
      expect(await sh('git rev-parse main')).toBe(latest);
      await sh(
        'git merge --no-edit main; echo extra > extra.txt; git add extra.txt; git commit -m extra',
      );
      await workers.collect(job);
      await workers.stop(job);
      const previous = await host('rev-parse', 'HEAD');
      await writeFile(join(repository, 'latest.txt'), 'latest');
      await main('add', 'latest.txt');
      await main('commit', '-m', 'more changes');
      const current = await main('rev-parse', 'HEAD');
      sh = await start();
      await sh('git rebase --onto main HEAD~1');
      const rebased = await sh('git rev-parse HEAD');
      await workers.collect(job);
      await workers.stop(job);
      expect(await host('rev-parse', 'HEAD')).toBe(rebased);
      expect(await host('rev-parse', 'HEAD^')).toBe(current);
      expect(await main('rev-parse', 'main')).toBe(current);
      expect(previous).not.toBe(rebased);
      sh = await start();
      await sh('git switch -c other');
      await expect(workers.collect(job)).rejects.toThrow('分支');
      expect(await host('rev-parse', 'HEAD')).toBe(rebased);
      await sh('git switch ' + branch);
      await writeFile(join(workspace, 'concurrent.txt'), 'host stage');
      await host('add', 'concurrent.txt');
      await expect(workers.collect(job)).rejects.toThrow('宿主工作区已变化');
      expect(await host('diff', '--cached', '--name-only')).toBe('concurrent.txt');
    } finally {
      await workers.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120000,
);
