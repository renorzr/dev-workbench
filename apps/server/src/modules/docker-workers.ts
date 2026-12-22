import { createHash } from 'node:crypto';
import { mkdir, realpath, lstat, rm, mkdtemp, readdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { execFile } from 'node:child_process';

import { CodexRuntime, inspectCodexExecutable, type Runtime } from '@workbench/runtime-adapter';
import { git } from '../infrastructure/git.js';
import { prepareGit, refreshRefs, importGit, type PrivateGit } from './docker-git.js';
import { DockerResources, docker, projectFile } from './docker-resources.js';

const hash = (data: string) => createHash('sha256').update(data).digest('hex').slice(0, 24);
const mount = (src: string, dst = src, ro = true) => {
  if ([src, dst].some((p) => /[,"\n\r]/.test(p)))
    throw Error('Docker 挂载路径不能含逗号、双引号或换行');
  return ['--mount', 'type=bind,src=' + src + ',dst=' + dst + (ro ? ',readonly' : '')];
};
async function entry(path: string) {
  return lstat(path).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
}

// The project opts in by keeping a local .secrets directory. Never mount the
// repository itself or follow a source symlink into a different directory.
export async function projectSecretMounts({
  repo,
  workspace,
  readOnly,
}: Pick<DockerInput, 'repo' | 'workspace' | 'readOnly'>) {
  if (readOnly) return [];
  const source = join(repo, '.secrets');
  if (!(await entry(source))?.isDirectory() || (await realpath(source)) !== source) return [];
  const args = mount(source);
  const target = join(workspace, '.secrets');
  const local = await entry(target);
  // Keep workspace-specific configuration intact. The original absolute
  // path remains available for scripts that accept an explicit key path.
  if (local && (!local.isDirectory() || (await readdir(target)).length)) return args;
  const ignored = await git(workspace, ['check-ignore', '-q', '--', '.secrets/']).then(
    () => true,
    (e) => {
      if (e.code === 1) return false;
      throw e;
    },
  );
  if (!ignored || (await git(workspace, ['ls-files', '--', '.secrets']))) return args;
  // Let the workspace owner create the empty mount point, not the Docker daemon.
  if (!local) await mkdir(target, { mode: 0o700 });
  return [...args, ...mount(source, target)];
}
type Worker = {
  git?: PrivateGit;
  id: string;
  name: string;
  runtime: Runtime;
  dir: string;
  runId: string;
};
export interface DockerInput {
  job: string;
  runId: string;
  project: string;
  ticket: string;
  workspace: string;
  repo: string;
  defaultBranch: string;
  branch: string;
  resultIds: string[];
  image: string;
  materials: string[];
  exportDir?: string;
  readOnly?: boolean;
}
const builds = new Map<string, Promise<string>>();
async function resolveImage(input: DockerInput) {
  if (input.image !== 'Dockerfile') return input.image;
  const source = await projectFile(input.repo, 'Dockerfile');
  if (!source) throw Error('项目缺少 .workbench/Dockerfile');
  const tag = 'dev-workbench/project:' + hash(input.project + source);
  if (!builds.has(tag)) {
    const build = new Promise<string>((ok, fail) => {
      const child = execFile(
        'docker',
        ['build', '-t', tag, '-'],
        { timeout: 600000, maxBuffer: 4 * 1024 * 1024 },
        (e) =>
          e
            ? fail(Error('项目开发镜像构建失败，请检查 .workbench/Dockerfile 和 Docker 服务'))
            : ok(tag),
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(source);
    });
    builds.set(tag, build);
    void build.finally(() => builds.delete(tag)).catch(() => {});
  }
  return builds.get(tag)!;
}
// Use the existing app-server's short-lived ChatGPT token via the protocol only.
// No refresh token, auth.json, Git credentials or host environment enters Docker.
async function login(host: Runtime, refresh = false) {
  if (!(host instanceof CodexRuntime)) throw Error('Docker 模式需要 Codex ChatGPT 登录');
  const auth = await host.request('getAuthStatus', { includeToken: true, refreshToken: refresh });
  if (
    !['chatgpt', 'chatgptAuthTokens'].includes(String(auth.authMethod)) ||
    typeof auth.authToken !== 'string'
  )
    throw Error('请先在本机以 ChatGPT 账户登录 Codex，再使用 Docker 模式');
  const accessToken = auth.authToken;
  const claims = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString())[
    'https://api.openai.com/auth'
  ];
  if (!claims?.chatgpt_account_id) throw Error('无法识别当前 Codex 账户');
  return {
    accessToken,
    chatgptAccountId: claims.chatgpt_account_id,
    chatgptPlanType: claims.chatgpt_plan_type ?? null,
  };
}
export class DockerWorkers {
  readonly running = new Map<string, Worker>();
  readonly resources: DockerResources;
  private owner: string;
  private closed = false;
  private pending = new Map<string, AbortController>();
  private stopping = new Map<string, Promise<void>>();
  constructor(
    readonly root: string,
    notify: (job: string) => void,
  ) {
    this.owner = 'dev-workbench.owner=' + hash(resolve(root));
    this.resources = new DockerResources(notify);
  }
  async start(input: DockerInput, host?: Runtime): Promise<Runtime> {
    if (this.closed || this.pending.has(input.job)) throw Error('开发容器正在启动或服务已关闭');
    const controller = new AbortController();
    this.pending.set(input.job, controller);
    try {
      return await this.launch(input, controller.signal, host);
    } finally {
      this.pending.delete(input.job);
    }
  }
  private async launch(input: DockerInput, signal: AbortSignal, host?: Runtime) {
    const { job, workspace, repo, project, ticket, runId } = input;
    if (this.running.has(job)) throw Error('当前任务已有开发容器');
    if (
      ![project, ticket, job, runId].every((v) => /^[0-9a-f-]{36}$/i.test(v)) ||
      workspace === repo ||
      (await realpath(workspace)) !== workspace ||
      !workspace.startsWith(resolve(this.root, 'workspaces', project) + '/') ||
      !(await lstat(join(workspace, '.git'))).isFile()
    )
      throw Error('Docker 只支持当前项目的独立 Git 工作区');
    const image = await resolveImage(input);
    signal.throwIfAborted();
    const exe = await realpath((await inspectCodexExecutable()).binary);
    const name = 'wb-' + hash(this.root + job + runId);
    const temp = resolve(this.root, 'runtimes', 'docker', 'temporary');
    await mkdir(temp, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(temp, 'worker-'));
    let id = '';
    try {
      const state = resolve(this.root, 'runtimes', 'docker', project, ticket);
      const sessions = join(state, 'sessions'),
        cache = resolve(this.root, 'runtimes', 'docker', project, 'npm');
      for (const path of [sessions, cache]) await mkdir(path, { recursive: true, mode: 0o700 });
      const privateGit = await prepareGit(this.root, input, dir);
      const { meta, pointer, objects } = privateGit;
      await mkdir(join(dir, 'codex', 'sessions'), { recursive: true });
      const args = [
        'create',
        '--pull=never',
        '--name',
        name,
        '--label',
        this.owner,
        '--label',
        'dev-workbench.job=' + job,
        '--init',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--user',
        String(process.getuid!()) + ':' + process.getgid!(),
        '--pids-limit',
        '512',
        '--cpus',
        '1.5',
        '--memory',
        '2g',
        '--memory-swap',
        '2g',
        '--shm-size',
        '512m',
        '--tmpfs',
        '/tmp:rw,exec,nosuid,size=1g',
        '--tmpfs',
        '/wb-home:rw,exec,nosuid,mode=1777,size=512m',
        '--workdir',
        workspace,
        '--env',
        'HOME=/wb-home',
        '--env',
        'CODEX_HOME=/wb-codex',
        '--env',
        'npm_config_cache=/wb-cache',
        '--env',
        'GIT_OPTIONAL_LOCKS=0',
        ...mount(workspace, workspace, !!input.readOnly),
        ...(await projectSecretMounts(input)),
        ...mount(pointer, join(workspace, '.git')),
        ...mount(meta, '/workbench-git', !!input.readOnly),
        ...mount(objects, '/workbench-objects'),
        ...mount(join(dir, 'codex'), '/wb-codex', false),
        ...mount(sessions, '/wb-codex/sessions', false),
        ...mount(cache, '/wb-cache', !!input.readOnly),
        ...mount(exe, '/opt/wb/codex'),
        ...input.materials.flatMap((path) => mount(path)),
        ...(input.exportDir ? mount(input.exportDir, input.exportDir, false) : []),
      ];
      for (const bin of ['codex-exec-server', 'codex-code-mode-host']) {
        const file = join(dirname(exe), bin);
        if ((await lstat(file).catch(() => null))?.isFile())
          args.push(...mount(file, '/opt/wb/' + bin));
      }
      args.push('--entrypoint', '/bin/sh', image, '-c', 'exec sleep infinity');
      signal.throwIfAborted();
      id = await docker(args);
      await docker(['start', id]);
      if (!input.readOnly) await refreshRefs(id, privateGit);
      const runtime = new CodexRuntime({
        binary: 'docker',
        cwd: workspace,
        args: [
          'exec',
          '-i',
          id,
          '/opt/wb/codex',
          '-c',
          'cli_auth_credentials_store="file"',
          'app-server',
          '--stdio',
        ],
        refreshAuth: host ? () => login(host, true) : undefined,
      });
      signal.throwIfAborted();
      this.running.set(job, {
        runtime,
        id,
        name,
        dir,
        runId,
        git: input.readOnly ? undefined : privateGit,
      });
      await this.resources.add(job, id, name, repo);
      if (signal.aborted) await this.resources.remove(job);
      signal.throwIfAborted();
      await runtime.start();
      if (host) {
        const token = await login(host);
        await runtime
          .request('account/login/start', { type: 'chatgptAuthTokens', ...token })
          .catch(() => {
            throw Error('容器内 Codex 登录失败，请检查宿主机登录状态');
          });
      }
      signal.throwIfAborted();
      return runtime;
    } catch (error) {
      if (this.running.has(job)) await this.stop(job);
      else {
        if (id) await docker(['rm', '-f', id]);
        await rm(dir, { recursive: true, force: true });
      }
      throw error;
    }
  }
  async collect(job: string) {
    const worker = this.running.get(job);
    if (!worker?.git) throw Error('未找到当前开发容器的可写 Ticket 仓库');
    await importGit(worker.id, worker.git);
  }
  async verifyStopped(job: string) {
    await this.stop(job);
    const ids = await docker([
      'ps',
      '-aq',
      '--filter',
      'label=' + this.owner,
      '--filter',
      'label=dev-workbench.job=' + job,
    ]);
    for (const id of ids.split('\n').filter(Boolean)) await docker(['rm', '-f', id]);
  }
  async stop(job: string) {
    this.pending.get(job)?.abort();
    const prev = this.stopping.get(job);
    if (prev) return prev;
    const worker = this.running.get(job);
    if (!worker) return;
    const stop = (async () => {
      await worker.runtime.stop().catch(() => {});
      await docker(['rm', '-f', worker.id]).catch(async (e) => {
        if (await docker(['ps', '-aq', '--filter', 'id=' + worker.id])) throw e;
      });
      await this.resources.remove(job);
      this.running.delete(job);
      await rm(worker.dir, { recursive: true, force: true });
    })();
    this.stopping.set(job, stop);
    try {
      await stop;
    } finally {
      this.stopping.delete(job);
    }
  }
  async recover() {
    const ids = await docker(['ps', '-aq', '--filter', 'label=' + this.owner]);
    for (const id of ids.split('\n').filter(Boolean)) await docker(['rm', '-f', id]);
    await rm(resolve(this.root, 'runtimes', 'docker', 'temporary'), {
      recursive: true,
      force: true,
    });
  }
  async close() {
    this.closed = true;
    for (const c of this.pending.values()) c.abort();
    await Promise.all([...this.running.keys()].map((job) => this.stop(job)));
  }
}
