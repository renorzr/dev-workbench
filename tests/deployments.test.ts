import { it, expect } from 'vitest';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, rm, copyFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import {
  projects,
  jobs,
  runs,
  deployments,
  approvals,
  projectClaims,
  openDatabase,
} from '@workbench/database';
import type { RunOptions } from '@workbench/runtime-adapter';
import { fixture, until, TestRuntime } from './helpers.js';
import { Workbench } from '../apps/server/src/workbench.js';
import Fastify from 'fastify';
import { registerRoutes } from '../apps/server/src/routes.js';
import { Dependencies } from '../apps/server/src/modules/dependencies.js';
import { git } from '../apps/server/src/infrastructure/git.js';
import { gitSnapshot, snapshotHash } from '../apps/server/src/infrastructure/git.js';
import { Preparations } from '../apps/server/src/modules/preparations.js';

async function deploymentFixture() {
  let developerCalls = 0;
  let developerHook: ((options: RunOptions) => Promise<void>) | undefined;
  const f = await fixture(async (options) => {
    if (options.role === 'DEVELOPER') {
      developerCalls++;
      await developerHook?.(options);
    }
  });
  const site = join(f.root, 'site');
  await mkdir(site);
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url!, 'http://localhost').pathname;
      const body = await readFile(join(site, path === '/' ? 'index.html' : path));
      response.setHeader('Content-Type', path.endsWith('.json') ? 'application/json' : 'text/html');
      response.end(body);
    } catch {
      response.statusCode = 404;
      response.end('not found');
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address() as { port: number };
  const url = `http://127.0.0.1:${address.port}`;
  const configDir = join(f.repositoryPath, '.workbench');
  const gate = join(f.root, 'gate');
  const fail = join(f.root, 'fail');
  const counter = join(f.root, 'publishes');
  const buildCounter = join(f.root, 'builds');
  const script = `import {readFile,writeFile,mkdir,copyFile,access} from 'node:fs/promises';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
const site=${JSON.stringify(site)}, gate=${JSON.stringify(gate)}, fail=${JSON.stringify(fail)};
const artifact=process.env.WORKBENCH_ARTIFACT_DIR, phase=process.argv[2];
const exists=async p=>access(p).then(()=>true,()=>false);
if(phase==='build') {
 await writeFile(join(artifact,'source-reference.json'),JSON.stringify({
  resultId:process.env.WORKBENCH_RESULT_ID,
  commit:process.env.WORKBENCH_SOURCE_COMMIT,
  savedSource:execFileSync('git',['show',process.env.WORKBENCH_SOURCE_COMMIT+':result.txt'],{cwd:process.env.WORKBENCH_SOURCE_DIR,encoding:'utf8'}),
 }));
 await writeFile(${JSON.stringify(buildCounter)},String(Number(await readFile(${JSON.stringify(buildCounter)},'utf8').catch(()=>0))+1));
 while(await exists(gate)) await new Promise(r=>setTimeout(r,25));
 await writeFile(join(artifact,'index.html'),'<html>built '+await readFile(join(process.env.WORKBENCH_SOURCE_DIR,'result.txt'),'utf8')+'</html>');
 console.log('build output is real');
}
if(phase==='deploy') {
 await mkdir(join(artifact,'before'),{recursive:true});
 for(const f of ['index.html','.workbench-deployment.json']) {
  await copyFile(join(site,f),join(artifact,'before',f)).catch(()=>{});
 }
 await copyFile(join(artifact,'index.html'),join(site,'index.html'));
 await copyFile(process.env.WORKBENCH_DEPLOYMENT_MANIFEST,join(site,'.workbench-deployment.json'));
 await writeFile(${JSON.stringify(counter)},String(Number(await readFile(${JSON.stringify(counter)},'utf8').catch(()=>0))+1));
 while(await exists(gate+'-publish')) await new Promise(r=>setTimeout(r,25));
}
if(phase==='verify') {
 if(await exists(fail)) throw new Error('application smoke check failed');
 const body=await (await fetch(process.env.WORKBENCH_DEPLOY_URL)).text();
 if(!body.includes('implemented')) throw new Error('wrong app output');
}
if(phase==='rollback') for(const f of ['index.html','.workbench-deployment.json']) {
 await copyFile(join(artifact,'before',f),join(site,f)).catch(()=>{});
}
`;
  const config = {
    version: 1,
    url,
    scripts: ['local.mjs'],
    timeoutSeconds: 15,
    build: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/local.mjs" build',
    deploy: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/local.mjs" deploy',
    verify: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/local.mjs" verify',
    rollback: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/local.mjs" rollback',
  };
  async function configure(repository = f.repositoryPath) {
    const target = join(repository, '.workbench');
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'deploy.json'), JSON.stringify(config));
    await writeFile(join(target, 'local.mjs'), script);
    if (repository === f.repositoryPath) {
      await git(repository, ['add', '--', '.workbench']);
      await git(repository, ['commit', '-m', 'Configure versioned deployment']);
    }
    f.store.db
      .update(projects)
      .set({ deploymentMode: 'AUTO', reviewBatchSize: 0 })
      .where(eq(projects.id, f.project.id))
      .run();
  }
  const createTicket = () =>
    f.w.tasks.createTicket(f.project.id, {
      title: 'Deploy feature',
      description: 'implement and deploy',
      executionAuthorization: 'AUTHORIZED',
    });
  return {
    ...f,
    site,
    url,
    gate,
    fail,
    counter,
    configDir,
    config,
    script,
    configure,
    createTicket,
    calls: () => developerCalls,
    setDeveloperHook: (hook: (options: RunOptions) => Promise<void>) => {
      developerHook = hook;
    },
    async close() {
      await f.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

it('builds the actual Ticket workspace, verifies public version, and only then makes it reviewable', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    await writeFile(f.gate, 'wait');
    const ticket = f.createTicket();
    await until(() => f.w.deployments.list(ticket.id)[0]?.phase === 'BUILDING');
    expect(f.w.tasks.ticket(ticket.id).status).toBe('IN_PROGRESS');
    expect(f.store.db.select().from(projectClaims).get()).toBeDefined();
    await rm(f.gate);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const d = f.w.deployments.list(ticket.id)[0]!;
    expect(d.status).toBe('READY');
    expect(d.sourceHash).toBeTruthy();
    expect(d.configHash).toBeTruthy();
    const result = new Dependencies(f.store.db).result(d.resultId!);
    expect(
      JSON.parse(await readFile(join(d.artifactPath, 'source-reference.json'), 'utf8')),
    ).toEqual({
      resultId: result.id,
      commit: result.commit,
      savedSource: 'implemented\n',
    });
    const workspace = f.w.snapshot(f.project.id).workspaces.find((w) => w.id === d.workspaceId)!;
    expect(await git(workspace.path, ['status', '--porcelain'])).toContain('?? result.txt');
    expect(await git(workspace.path, ['diff', '--cached'])).toBe('');
    const marker = await (await fetch(f.url + '/.workbench-deployment.json')).json();
    expect(marker).toMatchObject({
      deploymentId: d.id,
      sourceHash: d.sourceHash,
      resultId: result.id,
      sourceCommit: result.commit,
    });
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBe(d.id);
    expect(f.store.db.select().from(jobs).all()).toHaveLength(1);
    expect(f.store.db.select().from(approvals).all()).toHaveLength(1);
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
    expect(await readFile(join(d.artifactPath, 'deployment.log'), 'utf8')).toContain(
      'build output is real',
    );
  } finally {
    await f.close();
  }
});

it.each([
  { advanced: true, dirty: false },
  { advanced: false, dirty: false },
  { advanced: true, dirty: true },
])(
  'resumes failed deployment with a new validation run only when main advanced ($advanced, tracked edits $dirty)',
  async ({ advanced, dirty }) => {
    const f = await deploymentFixture();
    try {
      await f.configure();
      await writeFile(f.fail, 'fail');
      if (dirty)
        f.setDeveloperHook(async ({ cwd }) => {
          await writeFile(join(cwd, 'README.md'), 'local work');
        });
      const ticket = f.createTicket();
      await until(() => f.w.tasks.ticket(ticket.id).status === 'FAILED', 15000);
      const failed = f.w.deployments.list(ticket.id)[0]!;
      const priorCalls = f.calls();
      await rm(f.fail);
      if (advanced) {
        await writeFile(join(f.repositoryPath, 'new-main.txt'), 'upstream');
        await git(f.repositoryPath, ['add', 'new-main.txt']);
        await git(f.repositoryPath, ['commit', '-m', 'Advance main']);
      }
      const main = await git(f.repositoryPath, ['rev-parse', 'main']);
      let prompt = '';
      f.setDeveloperHook(async (options) => {
        prompt = options.prompt;
        if (dirty && prompt.includes('上次部署的成果已落后')) {
          // Simulate the Developer preserving tracked edits while integrating main.
          await git(options.cwd, ['add', 'README.md']);
          await git(options.cwd, ['commit', '-m', 'Preserve local work']);
          await git(options.cwd, ['merge', '--no-edit', main]);
        }
      });
      await f.w.scheduler.resume(f.project.id, failed.jobId);
      await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 12000);
      const ready = f.w.deployments.list(ticket.id)[0]!;
      expect(ready.status).toBe('READY');
      expect(ready.workspaceId).toBe(failed.workspaceId);
      expect(ready.resultId === failed.resultId).toBe(!advanced);
      expect(f.calls()).toBe(priorCalls + Number(advanced));
      if (advanced) {
        expect(prompt).toContain('上次部署的成果已落后');
        expect(prompt).toContain('本次验证范围：' + ticket.testScope);
        const result = new Dependencies(f.store.db).result(ready.resultId!);
        await git(f.repositoryPath, ['merge-base', '--is-ancestor', main, result.commit]);
        expect(await git(f.repositoryPath, ['show', result.commit + ':result.txt'])).toBe(
          'implemented',
        );
        if (dirty)
          expect(await git(f.repositoryPath, ['show', result.commit + ':README.md'])).toBe(
            'local work',
          );
        expect(await git(f.repositoryPath, ['rev-parse', 'main'])).toBe(main);
      }
    } finally {
      await f.close();
    }
  },
  35000,
);

it('missing configuration cannot become REVIEW, and a deployment Action reuses completed code without another model call', async () => {
  const f = await deploymentFixture();
  try {
    f.store.db
      .update(projects)
      .set({ deploymentMode: 'AUTO', reviewBatchSize: 0 })
      .where(eq(projects.id, f.project.id))
      .run();
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'FAILED');
    expect(f.w.deployments.list(ticket.id)[0]?.phase).toBe('CONFIGURING');
    expect(f.calls()).toBe(2); // Initial development and one configuration diagnosis.
    expect(f.w.deployments.list(ticket.id)).toHaveLength(1);
    const workspace = f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)!;
    await f.configure(workspace.path);
    const a = f.w.tasks.createDeploymentAction(f.project.id, ticket.id);
    const duplicate = f.w.tasks.createDeploymentAction(f.project.id, ticket.id);
    expect(duplicate.id).toBe(a.id);
    await until(() => f.w.tasks.action(a.id).status === 'COMPLETED', 10000);
    expect(f.w.tasks.ticket(ticket.id).status).toBe('REVIEW');
    expect(f.calls()).toBe(2); // Initial development and one configuration diagnosis.
  } finally {
    await f.close();
  }
});

it('failed verification rolls back to the previous version and keeps the failed deployment visible', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const first = f.w.deployments.list(ticket.id)[0]!;
    await writeFile(f.fail, 'fail smoke check');
    const action = f.w.tasks.createDeploymentAction(f.project.id, ticket.id);
    await until(() => f.w.tasks.action(action.id).status === 'FAILED', 10000);
    expect(f.w.deployments.list(ticket.id)[0]).toMatchObject({
      status: 'FAILED',
      phase: 'ROLLING_BACK',
    });
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBe(first.id);
    expect((await (await fetch(f.url + '/.workbench-deployment.json')).json()).deploymentId).toBe(
      first.id,
    );
    expect(f.calls()).toBe(1);
  } finally {
    await f.close();
  }
});

it('a successful HTML response with an old deployment marker cannot pass verification', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    f.config.deploy =
      'cp "$WORKBENCH_ARTIFACT_DIR/index.html" ' + JSON.stringify(join(f.site, 'index.html'));
    await writeFile(join(f.configDir, 'deploy.json'), JSON.stringify(f.config));
    await git(f.repositoryPath, ['add', '.workbench']);
    await git(f.repositoryPath, ['commit', '-m', 'Update deployment recipe']);
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'FAILED', 15000);
    expect(f.w.deployments.list(ticket.id).every((d) => d.status !== 'READY')).toBe(true);
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBeNull();
  } finally {
    await f.close();
  }
});

it('running and repeat deployments use saved Ticket scripts despite primary configuration changes', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    await writeFile(f.gate, 'wait');
    const ticket = f.createTicket();
    await until(() => f.w.deployments.list(ticket.id)[0]?.phase === 'BUILDING');
    await writeFile(
      join(f.configDir, 'local.mjs'),
      "throw new Error('new configuration must not affect the running build');",
    );
    await rm(f.gate);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    expect(f.w.deployments.list(ticket.id)[0]?.status).toBe('READY');
    const action = f.w.tasks.createDeploymentAction(f.project.id, ticket.id);
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED');
    expect(f.w.deployments.list(ticket.id)[0]?.status).toBe('READY');
  } finally {
    await f.close();
  }
});

it('deploys Ticket recipe repairs, previews their saved configuration, and merges them only on acceptance', async () => {
  const f = await deploymentFixture();
  const app = Fastify();
  registerRoutes(app, f.w);
  try {
    await f.configure();
    const mainHead = await git(f.repositoryPath, ['rev-parse', 'HEAD']);
    const build =
      'printf ticket-recipe > "$WORKBENCH_ARTIFACT_DIR/recipe-used" && ' + f.config.build;
    const script = f.script + '\nconsole.log("Ticket-owned script");\n\n';
    f.setDeveloperHook(async (options) => {
      await writeFile(
        join(options.cwd, '.workbench/deploy.json'),
        JSON.stringify({ ...f.config, build }),
      );
      await writeFile(join(options.cwd, '.workbench/local.mjs'), script);
    });
    // A broken primary checkout must not override the recipe being reviewed.
    await writeFile(join(f.configDir, 'deploy.json'), 'invalid primary config');
    await writeFile(
      join(f.configDir, 'local.mjs'),
      'throw Error("primary script must not execute")',
    );
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const deployed = f.w.deployments.list(ticket.id)[0]!;
    expect(deployed.config?.build).toBe(build);
    expect(await readFile(join(deployed.artifactPath, 'recipe-used'), 'utf8')).toBe(
      'ticket-recipe',
    );
    expect(await readFile(join(deployed.artifactPath, 'scripts/local.mjs'), 'utf8')).toBe(script);
    expect(await git(f.repositoryPath, ['rev-parse', 'HEAD'])).toBe(mainHead);
    expect(await readFile(join(f.configDir, 'deploy.json'), 'utf8')).toBe('invalid primary config');
    const configuration = await app.inject({
      method: 'GET',
      url: `/api/tickets/${ticket.id}/deployment-config`,
    });
    expect(configuration.statusCode).toBe(200);
    expect(configuration.json()).toMatchObject({ valid: true, config: { build } });
    // Remove only test-created primary edits, then accept the exact deployed result.
    await git(f.repositoryPath, ['restore', '--', '.workbench']);
    await f.w.acceptances.request(ticket.id, deployed.resultId!, deployed.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'DONE');
    expect(JSON.parse(await readFile(join(f.configDir, 'deploy.json'), 'utf8')).build).toBe(build);
    expect(await readFile(join(f.configDir, 'local.mjs'), 'utf8')).toBe(script);
    expect(await git(f.repositoryPath, ['status', '--porcelain'])).toBe('');
    expect(f.calls()).toBe(1);
  } finally {
    await app.close();
    await f.close();
  }
});

it('refuses a missing or linked Ticket deployment script instead of falling back to primary files', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    f.setDeveloperHook(async (options) => {
      await rm(join(options.cwd, '.workbench/local.mjs'));
    });
    const missing = f.createTicket();
    await until(() => f.w.tasks.ticket(missing.id).status === 'FAILED');
    expect(f.w.deployments.list(missing.id)[0]?.error).toContain(
      '固定成果中缺少普通文件 .workbench/local.mjs',
    );
    f.setDeveloperHook(async (options) => {
      await rm(join(options.cwd, '.workbench/local.mjs'));
      await symlink(join(f.configDir, 'local.mjs'), join(options.cwd, '.workbench/local.mjs'));
    });
    const linked = f.createTicket();
    await until(() => f.w.tasks.ticket(linked.id).status === 'FAILED');
    expect(f.w.deployments.list(linked.id)[0]?.error).toContain(
      '固定成果中缺少普通文件 .workbench/local.mjs',
    );
    expect(await git(f.repositoryPath, ['status', '--porcelain'])).toBe('');
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBeNull();
  } finally {
    await f.close();
  }
});

it('maintenance stays queued while publishing and cancellation stops deployment without stopping the Runtime', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    await writeFile(f.gate + '-publish', 'wait');
    const ticket = f.createTicket();
    await until(() => f.w.deployments.list(ticket.id)[0]?.phase === 'PUBLISHING');
    const job = f.store.db.select().from(jobs).get()!;
    const maintenance = f.w.tasks.createAction(f.project.id, {
      description: 'maintain deployment config',
      executionMode: 'WORKSPACE_WRITE',
    });
    expect(f.w.tasks.action(maintenance.id).status).toBe('PENDING');
    await f.w.scheduler.cancel(f.project.id, job.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'CANCELLED');
    expect(f.w.deployments.list(ticket.id)[0]?.status).toBe('INTERRUPTED');
    expect(f.instances[0]?.alive).toBe(true);
    await until(() => f.w.tasks.action(maintenance.id).status === 'COMPLETED');
  } finally {
    await f.close();
  }
});

it('after reopening SQLite it verifies a published version and finishes the original Job without publishing twice', async () => {
  const f = await deploymentFixture();
  let store: ReturnType<typeof openDatabase> | undefined;
  let restarted: Workbench | undefined;
  try {
    await f.configure();
    await writeFile(f.gate + '-publish', 'wait');
    const ticket = f.createTicket();
    await until(async () => {
      const d = f.w.deployments.list(ticket.id)[0];
      return (
        d?.phase === 'PUBLISHING' && (await readFile(f.counter, 'utf8').catch(() => '0')) === '1'
      );
    });
    const d = f.w.deployments.list(ticket.id)[0]!;
    await f.w.close();
    expect(f.w.deployments.get(d.id).status).toBe('INTERRUPTED');
    await rm(f.gate + '-publish');
    const path = join(f.root, 'reopened.db');
    await f.store.sqlite.backup(path);
    store = openDatabase(path);
    restarted = new Workbench(
      store.db,
      f.root,
      () => {},
      () => new TestRuntime(),
    );
    await restarted.start();
    await until(() => restarted!.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    expect(await readFile(f.counter, 'utf8')).toBe('1');
    expect(store.db.select().from(jobs).all()).toHaveLength(1);
    expect(store.db.select().from(runs).where(eq(runs.jobId, d.jobId)).all()).toHaveLength(1);
    expect(restarted.deployments.get(d.id).status).toBe('READY');
  } finally {
    await restarted?.close();
    store?.close();
    await f.close();
  }
});

it('a maintenance Action can configure deployment then publish a named Ticket in the same queued Job', async () => {
  const f = await deploymentFixture();
  try {
    f.store.db
      .update(projects)
      .set({ deploymentMode: 'AUTO', reviewBatchSize: 0 })
      .where(eq(projects.id, f.project.id))
      .run();
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'FAILED');
    f.setDeveloperHook((options) => f.configure(options.cwd));
    const primary = f.w.snapshot(f.project.id).workspaces.find((w) => w.kind === 'PRIMARY')!;
    expect(() =>
      f.w.tasks.createAction(f.project.id, {
        description: 'Invalid primary repair',
        type: 'MAINTENANCE',
        executionMode: 'WORKSPACE_WRITE',
        workspaceId: primary.id,
        deployAfterTicketId: ticket.id,
      }),
    ).toThrow('部署配置修复必须在目标 Ticket 工作区执行');
    const action = f.w.tasks.createAction(f.project.id, {
      description: 'CONFIGURE_AND_DEPLOY',
      type: 'MAINTENANCE',
      executionMode: 'WORKSPACE_WRITE',
      deployAfterTicketId: ticket.id,
    });
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED', 10000);
    expect(f.w.tasks.ticket(ticket.id).status).toBe('REVIEW');
    expect(f.calls()).toBe(3); // Initial development, configuration diagnosis and explicit maintenance.
    expect(action.workspaceId).not.toBe(primary.id);
    expect(await git(f.repositoryPath, ['status', '--porcelain'])).toBe('');
    const d = f.w.deployments.list(ticket.id)[0]!;
    expect(d.jobId).toBe(
      f.store.db
        .select()
        .from(jobs)
        .all()
        .find((j) => j.targetId === action.id)!.id,
    );
    expect(d.workspaceId).toBe(
      f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)!.id,
    );
  } finally {
    await f.close();
  }
});

it('deployment command timeouts stop the owned process group, preserve the old site and release the writer', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const original = f.w.projects.get(f.project.id).currentDeploymentId;
    f.config.timeoutSeconds = 1;
    f.config.build = 'sleep 30';
    const workspace = f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)!;
    await writeFile(join(workspace.path, '.workbench/deploy.json'), JSON.stringify(f.config));
    const action = f.w.tasks.createDeploymentAction(f.project.id, ticket.id);
    await until(() => f.w.tasks.action(action.id).status === 'FAILED', 6000);
    expect(f.w.deployments.list(ticket.id)[0]).toMatchObject({
      status: 'FAILED',
      stopConfirmed: true,
      pid: null,
    });
    expect(f.w.deployments.list(ticket.id)[0]?.error).toContain('超过配置的 1 秒');
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBe(original);
    expect(f.store.db.select().from(projectClaims).all()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('the static publishing template verifies real resource hashes and restores the old entry on failure', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    await copyFile('docs/templates/local-static-deploy.mjs', join(f.configDir, 'static.mjs'));
    f.config.scripts = ['static.mjs'];
    f.config.build =
      'mkdir -p "$WORKBENCH_ARTIFACT_DIR/staged" && cp result.txt "$WORKBENCH_ARTIFACT_DIR/staged/index.html" && node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/static.mjs" collect "$WORKBENCH_ARTIFACT_DIR/staged"';
    f.config.deploy =
      'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/static.mjs" publish ' + JSON.stringify(f.site);
    f.config.verify = 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/static.mjs" verify';
    f.config.rollback =
      'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/static.mjs" rollback ' + JSON.stringify(f.site);
    await writeFile(join(f.configDir, 'deploy.json'), JSON.stringify(f.config));
    await git(f.repositoryPath, ['add', '.workbench']);
    await git(f.repositoryPath, ['commit', '-m', 'Update deployment recipe']);
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const first = f.w.projects.get(f.project.id).currentDeploymentId;
    f.config.verify = 'exit 1';
    const workspace = f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)!;
    await writeFile(join(workspace.path, '.workbench/deploy.json'), JSON.stringify(f.config));
    const action = f.w.tasks.createDeploymentAction(f.project.id, ticket.id);
    await until(() => f.w.tasks.action(action.id).status === 'FAILED', 10000);
    expect((await (await fetch(f.url + '/.workbench-deployment.json')).json()).deploymentId).toBe(
      first,
    );
    expect(await (await fetch(f.url)).text()).toContain('implemented');
  } finally {
    await f.close();
  }
});

it('restores a verified historical artifact without rebuilding changed source or asking a model', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const first = f.w.deployments.list(ticket.id)[0]!;
    const workspace = f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)!;
    await writeFile(join(workspace.path, 'result.txt'), 'changed after review');
    // A new build would fail; restoring this saved version must use its frozen scripts and output.
    await writeFile(
      join(f.configDir, 'deploy.json'),
      JSON.stringify({ ...f.config, build: 'exit 1' }),
    );
    const action = f.w.tasks.createDeploymentAction(f.project.id, ticket.id, undefined, first.id);
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED', 10000);
    const restored = f.w.deployments.list(ticket.id)[0]!;
    expect(restored).toMatchObject({
      status: 'READY',
      restoredFromId: first.id,
      sourceHash: first.sourceHash,
      configHash: first.configHash,
    });
    expect(restored.id).not.toBe(first.id);
    expect(await (await fetch(f.url)).text()).toContain('implemented');
    expect(f.calls()).toBe(1);
    expect(
      (await readFile(join(restored.artifactPath, 'deployment.log'), 'utf8')).includes(
        'build output is real',
      ),
    ).toBe(false);
  } finally {
    await f.close();
  }
});

it('an unverified publish without rollback cannot leave the previous site falsely marked current', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const first = f.w.deployments.list(ticket.id)[0]!;
    await writeFile(
      join(
        f.w.snapshot(f.project.id).workspaces.find((w) => w.ticketId === ticket.id)!.path,
        '.workbench/deploy.json',
      ),
      JSON.stringify({ ...f.config, rollback: undefined, verify: 'exit 1' }),
    );
    const action = f.w.tasks.createDeploymentAction(f.project.id, ticket.id);
    await until(() => f.w.tasks.action(action.id).status === 'FAILED', 10000);
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBeNull();
    await expect(f.w.deployments.assertCurrent(first.id)).rejects.toThrow('实际验收地址版本已变化');
  } finally {
    await f.close();
  }
});

it('the final real deployment covers exact upstream results and accepts each Ticket independently', async () => {
  const f = await deploymentFixture();
  const app = Fastify();
  registerRoutes(app, f.w);
  try {
    await f.configure();
    const a = f.createTicket();
    const b = f.w.tasks.createTicket(f.project.id, {
      title: 'Dependent UI',
      description: 'build on upstream',
      executionAuthorization: 'AUTHORIZED',
      dependsOn: [a.id],
    });
    await until(() => f.w.tasks.ticket(b.id).status === 'REVIEW', 10000);
    const d = f.w.deployments.list(b.id)[0]!;
    expect(d.ticketId).toBe(b.id);
    expect(new Dependencies(f.store.db).covers(d.id, a.id)).toBe(true);
    expect(f.w.deployments.list(a.id).some((record) => record.id === d.id)).toBe(true);
    const wrongVersion = await app.inject({
      method: 'PATCH',
      url: `/api/tickets/${a.id}`,
      payload: {
        status: 'DONE',
        resultId: f.w.tasks.ticket(a.id).currentResultId,
        deploymentId: 'old-version',
      },
    });
    expect(wrongVersion.statusCode).toBe(409);
    const accepted = await app.inject({
      method: 'PATCH',
      url: `/api/tickets/${a.id}`,
      payload: {
        status: 'DONE',
        resultId: f.w.tasks.ticket(a.id).currentResultId,
        deploymentId: d.id,
      },
    });
    expect(accepted.statusCode).toBe(200);
    await until(() => f.w.tasks.ticket(a.id).status === 'DONE');
    expect(f.w.tasks.ticket(b.id).status).toBe('REVIEW');
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: `/api/tickets/${b.id}`,
          payload: {
            status: 'DONE',
            resultId: f.w.tasks.ticket(b.id).currentResultId,
            deploymentId: d.id,
          },
        })
      ).statusCode,
    ).toBe(200);
    await until(() => f.w.tasks.ticket(b.id).status === 'DONE');
  } finally {
    await app.close();
    await f.close();
  }
});

it('refuses to deploy an older result after main advances and leaves the current live site intact', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const live = f.w.projects.get(f.project.id).currentDeploymentId,
      site = await readFile(join(f.site, 'index.html'), 'utf8'),
      publishes = await readFile(f.counter, 'utf8');
    await writeFile(join(f.repositoryPath, 'new-main.txt'), 'latest accepted code');
    await git(f.repositoryPath, ['add', 'new-main.txt']);
    await git(f.repositoryPath, ['commit', '-m', 'New main feature']);
    const action = f.w.tasks.createDeploymentAction(f.project.id, ticket.id);
    await until(() => f.w.tasks.action(action.id).status === 'FAILED', 10000);
    expect(f.w.deployments.list(ticket.id)[0]?.error).toContain('最新 main');
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBe(live);
    expect(await readFile(join(f.site, 'index.html'), 'utf8')).toBe(site);
    expect(await readFile(f.counter, 'utf8')).toBe(publishes);
  } finally {
    await f.close();
  }
});

it('reopens an accepted Ticket only with a separately verified and deployed new result', async () => {
  const f = await deploymentFixture();
  try {
    await f.configure();
    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const original = f.w.tasks.ticket(ticket.id),
      deployed = f.w.projects.get(f.project.id).currentDeploymentId!;
    f.w.acceptances.onQueued = undefined;
    await f.w.acceptances.request(ticket.id, original.currentResultId!, deployed);
    await f.w.acceptances.process(f.project.id);
    expect(f.w.tasks.ticket(ticket.id).status).toBe('DONE');
    const source = (await f.w.scheduler.diff(ticket.id)).workspace!;
    await writeFile(join(source.path, 'followup.txt'), 'post-acceptance change');
    const before = await gitSnapshot(source.path);
    const action = await new Preparations(f.store.db, f.root, f.w.tasks).request(ticket.id, {
      resultId: original.currentResultId!,
      includeChanges: true,
      workspaceHash: snapshotHash(before),
    });
    await until(() => f.w.tasks.action(action.id).status === 'COMPLETED', 12000);
    const updated = f.w.tasks.ticket(ticket.id),
      next = f.w.deployments.get(f.w.projects.get(f.project.id).currentDeploymentId!);
    expect(updated.status).toBe('REVIEW');
    expect(updated.currentResultId).not.toBe(original.currentResultId);
    expect(next.resultId).toBe(updated.currentResultId);
    expect(next.status).toBe('READY');
    expect(await gitSnapshot(source.path)).toEqual(before);
    expect(
      (await f.w.acceptances.detail(ticket.id)).records.some(
        (r) => r.resultId === original.currentResultId && r.status === 'COMPLETED',
      ),
    ).toBe(true);
    const reference = JSON.parse(
      await readFile(join(next.artifactPath, 'source-reference.json'), 'utf8'),
    );
    expect(await git(f.repositoryPath, ['show', reference.commit + ':followup.txt'])).toBe(
      'post-acceptance change',
    );
    await f.w.acceptances.request(ticket.id, updated.currentResultId!, next.id);
    await f.w.acceptances.process(f.project.id);
    expect(f.w.tasks.ticket(ticket.id).status).toBe('DONE');
  } finally {
    await f.close();
  }
});

it('keeps the live site and restores frozen artifacts after the accepted source worktree has been reclaimed', async () => {
  const f = await deploymentFixture();
  try {
    Object.assign(f.config, { artifactExecution: true });
    await f.configure();
    await writeFile(
      join(f.configDir, 'local.mjs'),
      f.script.replace(
        "if(phase==='deploy') {",
        `if(phase==='deploy' && process.env.WORKBENCH_SOURCE_DIR==='') {
 const marker=JSON.parse(await readFile(join(artifact,'payload-version.json'),'utf8'));
 if(marker.deploymentId!==process.env.WORKBENCH_DEPLOYMENT_ID) throw Error('unbound artifact marker');
}
if(phase==='deploy') {`,
      ) +
        `
if(phase==='build') await copyFile(process.env.WORKBENCH_DEPLOYMENT_MANIFEST,join(artifact,'payload-version.json'));
`,
    );
    await git(f.repositoryPath, ['add', '.workbench']);
    await git(f.repositoryPath, ['commit', '-m', 'Bind artifact manifest']);

    const ticket = f.createTicket();
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const first = f.w.deployments.list(ticket.id)[0]!;
    const originalCalls = f.calls();
    // An audited historical capability upgrade leaves its original recipe/hash intact.
    f.store.db
      .update(deployments)
      .set({
        config: { ...first.config, artifactExecution: false },
        executionContract: {
          artifactExecution: true,
          artifactManifestPaths: ['payload-version.json'],
        },
      })
      .where(eq(deployments.id, first.id))
      .run();
    await f.w.acceptances.request(ticket.id, first.resultId!, first.id);
    await until(() => f.w.tasks.ticket(ticket.id).status === 'DONE', 10000);
    f.w.cleanup.request(f.project.id);
    await until(async () => {
      await f.w.cleanup.process(f.project.id);
      return (
        f.w.cleanup.detail(f.project.id, ticket.id).workspaces[0]?.resourceStatus === 'CLEANED'
      );
    }, 10000);
    expect((await fetch(f.url)).status).toBe(200);
    expect((await (await fetch(f.url + '/.workbench-deployment.json')).json()).deploymentId).toBe(
      first.id,
    );
    // Live config and scripts may change; restoration must use the frozen recipe.
    await writeFile(join(f.configDir, 'local.mjs'), 'throw Error("must not use mutable script")');
    const action = f.w.tasks.createDeploymentAction(f.project.id, ticket.id, undefined, first.id);
    await until(() => ['COMPLETED', 'FAILED'].includes(f.w.tasks.action(action.id).status), 10000);
    expect(f.w.tasks.action(action.id).status).toBe('COMPLETED');
    const restored = f.w.deployments.list(ticket.id)[0]!;
    expect(restored).toMatchObject({
      status: 'READY',
      restoredFromId: first.id,
      resultId: first.resultId,
      workspaceId: first.workspaceId,
    });
    expect((await (await fetch(f.url + '/.workbench-deployment.json')).json()).deploymentId).toBe(
      restored.id,
    );
    expect(f.calls()).toBe(originalCalls);
  } finally {
    await f.close();
  }
});

it('publishes a test environment without HTTP verification and exposes live file progress and stage times', async () => {
  const f = await deploymentFixture();
  try {
    Object.assign(f.config, {
      verify: false,
      rollback: false,
      url: 'http://127.0.0.1:1/',
      deploy:
        `printf '%s\\n' 'WORKBENCH_PROGRESS {"completed":2,"total":5,"label":"发布文件"}'; ` +
        f.config.deploy,
    });
    await f.configure();
    await writeFile(f.gate + '-publish', 'wait');
    const ticket = f.createTicket();
    await until(
      () => !!f.w.deployments.fileProgress(f.w.deployments.list(ticket.id)[0]?.id ?? ''),
      10000,
    );
    const d = f.w.deployments.list(ticket.id)[0]!;
    expect(f.w.deployments.fileProgress(d.id)).toEqual({
      completed: 2,
      total: 5,
      label: '发布文件',
    });
    await rm(f.gate + '-publish');
    await until(() => f.w.tasks.ticket(ticket.id).status === 'REVIEW', 10000);
    const done = f.w.deployments.get(d.id);
    expect(done.status).toBe('READY');
    expect(done.phaseTimes?.map((p) => p.phase)).toEqual(['CONFIGURING', 'BUILDING', 'PUBLISHING']);
    expect(f.w.deployments.fileProgress(d.id)).toBeUndefined();
    await f.w.deployments.assertCurrent(d.id);
    expect(await readFile(join(done.artifactPath, 'deployment.log'), 'utf8')).not.toContain(
      '[VERIFYING]',
    );
  } finally {
    await f.close();
  }
});
it('fails a disposable deployment once without hidden rollback or AI repair', async () => {
  const f = await deploymentFixture();
  try {
    Object.assign(f.config, { verify: false, rollback: false, deploy: 'exit 31' });
    await f.configure();
    const t = f.createTicket();
    await until(() => f.w.tasks.ticket(t.id).status === 'FAILED', 10000);
    const records = f.w.deployments.list(t.id);
    expect(records).toHaveLength(1);
    expect(f.calls()).toBe(1);
    expect(records[0]).toMatchObject({ phase: 'PUBLISHING', status: 'FAILED' });
    expect(await readFile(join(records[0]!.artifactPath, 'deployment.log'), 'utf8')).not.toContain(
      'ROLLING_BACK',
    );
  } finally {
    await f.close();
  }
});

it('hands missing configuration back to the same authorized worktree and deploys the changed input', async () => {
  const f = await deploymentFixture();
  try {
    f.store.db
      .update(projects)
      .set({ deploymentMode: 'AUTO', reviewBatchSize: 0 })
      .where(eq(projects.id, f.project.id))
      .run();
    f.setDeveloperHook(async (options) => {
      if (options.prompt.includes('Backend 部署失败')) await f.configure(options.cwd);
    });
    const t = f.createTicket();
    await until(() => f.w.tasks.ticket(t.id).status === 'REVIEW', 15000);
    const records = f.w.deployments.list(t.id);
    expect(records.map((r) => r.status)).toEqual(['READY', 'FAILED']);
    expect(records[0]?.workspaceId).toBe(records[1]?.workspaceId);
    expect(f.calls()).toBe(2);
    expect(await readFile(f.counter, 'utf8')).toBe('1');
  } finally {
    await f.close();
  }
}, 20000);
