import { it, expect } from 'vitest';
import { createStaticHost } from '../apps/server/src/infrastructure/static-host.js';
import { mkdir, readFile, writeFile, cp, lstat, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { projects, deployments, workspaces } from '@workbench/database';
import { fixture, until } from './helpers.js';
import { git } from '../apps/server/src/infrastructure/git.js';
import { Deployments } from '../apps/server/src/modules/deployments.js';

async function setup(targetRelativePath = 'public') {
  const f = await fixture();
  f.store.db
    .update(projects)
    .set({ autoCleanupEnabled: false })
    .where(eq(projects.id, f.project.id))
    .run();
  f.w.cleanup.onQueued = undefined;
  const target = join(f.repositoryPath, targetRelativePath);
  await mkdir(target, { recursive: true });
  await writeFile(join(f.repositoryPath, '.gitignore'), targetRelativePath + '/\n');
  await git(f.repositoryPath, ['add', '.gitignore']);
  await git(f.repositoryPath, ['commit', '-m', 'Ignore generated publication in test fixture']);
  let serving = target;
  const server = createStaticHost(() => serving);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const fail = join(f.root, 'fail-verification');
  const verifyGate = join(f.root, 'verify-gate');
  const partial = join(f.root, 'partial-publication');
  const mapped = join(f.root, 'mapping-enabled');
  const configDir = join(f.repositoryPath, '.workbench');
  await mkdir(configDir);
  const script = `import {readFile,writeFile,mkdir,copyFile,access,rm} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const target=${JSON.stringify(target)}, artifact=process.env.WORKBENCH_ARTIFACT_DIR, id=process.env.WORKBENCH_DEPLOYMENT_ID;
const exists=async p=>access(p).then(()=>true,()=>false), phase=process.argv[2];
if(phase==='build') {
 if(await exists(${JSON.stringify(mapped)})) {
  let blocked=false;
  try{await writeFile(${JSON.stringify(join(f.repositoryPath, 'README.md'))},'bad write');}catch(e){blocked=e.code==='EROFS'||e.code==='EACCES';}
  if(!blocked) throw Error('primary repository was writable');
  await writeFile(join(target,'build-canary.txt'),'isolated build output');
  if(await readFile(join(target,'build-canary.txt'),'utf8')!=='isolated build output')throw Error('mapped build write failed');
  await rm(join(target,'build-canary.txt'));
 }
 const site=join(artifact,'site');await mkdir(join(site,'assets'),{recursive:true});
 const bundle='assets/app-'+id+'.js';
 await writeFile(join(site,'index.html'),'<html>implemented '+id+'<script src="/'+bundle+'"></script></html>');
 await writeFile(join(site,bundle),'version '+id);
 const inventory=[];for(const path of ['index.html',bundle]){const bytes=await readFile(join(site,path));inventory.push({path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')});}
 await writeFile(join(artifact,'files.json'),JSON.stringify(inventory));
}
if(phase==='publish') {
 if(await exists(${JSON.stringify(partial)})){await copyFile(process.env.WORKBENCH_DEPLOYMENT_MANIFEST,join(target,'.workbench-deployment.json'));process.exit(0);}
 await mkdir(join(artifact,'before'),{recursive:true});
 for(const file of ['index.html','.workbench-deployment.json']) await copyFile(join(target,file),join(artifact,'before',file)).catch(()=>{});
 const inventory=JSON.parse(await readFile(join(artifact,'files.json'),'utf8'));
 for(const item of inventory){await mkdir(dirname(join(target,item.path)),{recursive:true});await copyFile(join(artifact,'site',item.path),join(target,item.path));}
 // The child must see the same mapping even with a hard-coded absolute path.
 execFileSync(process.execPath,['-e', 'require("node:fs").copyFileSync(process.env.WORKBENCH_DEPLOYMENT_MANIFEST,'+JSON.stringify(join(target,'.workbench-deployment.json'))+')']);
}
if(phase==='verify') {
 while(await exists(${JSON.stringify(verifyGate)}))await new Promise(r=>setTimeout(r,25));
 if(await exists(${JSON.stringify(fail)}))throw Error('intentional verification failure');
 const marker=await(await fetch(process.env.WORKBENCH_DEPLOY_URL+'/.workbench-deployment.json')).json();
 if(marker.deploymentId!==id)throw Error('wrong public version');
}
if(phase==='rollback') for(const file of ['index.html','.workbench-deployment.json'])await copyFile(join(artifact,'before',file),join(target,file)).catch(()=>{});
`;
  await writeFile(join(configDir, 'static.mjs'), script);
  const config = JSON.stringify({
    version: 1,
    url,
    artifactExecution: true,
    scripts: ['static.mjs'],
    build: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/static.mjs" build',
    deploy: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/static.mjs" publish',
    verify: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/static.mjs" verify',
    rollback: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/static.mjs" rollback',
    timeoutSeconds: 15,
  });
  await writeFile(join(configDir, 'deploy.json'), config);
  await git(f.repositoryPath, ['add', '.workbench']);
  await git(f.repositoryPath, ['commit', '-m', 'Version static deployment recipe']);
  f.store.db
    .update(projects)
    // Each version exercises its own publication, even while older Tickets await review.
    .set({ deploymentMode: 'AUTO', reviewBatchSize: 0 })
    .where(eq(projects.id, f.project.id))
    .run();
  const create = async () => {
    const t = f.w.tasks.createTicket(f.project.id, {
      title: 'Static version',
      description: 'Implement and deploy',
      executionAuthorization: 'AUTHORIZED',
    });
    await until(() => ['REVIEW', 'FAILED'].includes(f.w.tasks.ticket(t.id).status), 15000);
    expect(f.w.tasks.ticket(t.id).status, JSON.stringify(f.w.deployments.list(t.id))).toBe(
      'REVIEW',
    );
    return { ticket: f.w.tasks.ticket(t.id), deployment: f.w.deployments.list(t.id)[0]! };
  };
  const marker = async () =>
    (await (await fetch(url + '/.workbench-deployment.json')).json()).deploymentId as string;
  const enroll = async (fullInventoryConfigHash?: string) => {
    const registration = await f.w.deployments.staticPublications.register(
      f.project.id,
      targetRelativePath,
      fullInventoryConfigHash,
    );
    serving = registration.servingPath;
    await writeFile(mapped, 'yes');
    return registration;
  };
  return {
    ...f,
    target,
    config,
    configDir,
    script,
    fail,
    verifyGate,
    partial,
    url,
    create,
    marker,
    enroll,
    async close() {
      await f.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

it.each(['public', 'output/site'])(
  'maps literal paths and child processes for %s, keeps only two versions and restores after source cleanup',
  async (relativePath) => {
    const f = await setup(relativePath);
    try {
      const a = await f.create();
      const before = await readFile(join(f.target, 'index.html'), 'utf8');
      const registered = await f.enroll(
        relativePath === 'output/site' ? a.deployment.configHash! : undefined,
      );
      expect(await f.marker()).toBe(a.deployment.id);
      const b = await f.create();
      expect(await f.marker()).toBe(b.deployment.id);
      expect(await readFile(join(f.target, 'index.html'), 'utf8')).toBe(before);
      expect(await readFile(join(f.repositoryPath, 'README.md'), 'utf8')).toBe('initial\n');
      expect(await lstat(join(f.target, 'build-canary.txt')).catch(() => null)).toBeNull();
      expect(await readFile(join(f.configDir, 'deploy.json'), 'utf8')).toBe(f.config);
      expect(await readFile(join(f.configDir, 'static.mjs'), 'utf8')).toBe(f.script);
      expect((await fetch(f.url + '/assets/app-' + a.deployment.id + '.js')).status).toBe(200);
      await f.w.acceptances.request(b.ticket.id, b.deployment.resultId!, b.deployment.id);
      await until(() => f.w.tasks.ticket(b.ticket.id).status === 'DONE');
      f.w.cleanup.request(f.project.id);
      await f.w.cleanup.process(f.project.id);
      const workspace = f.store.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, b.deployment.workspaceId))
        .get()!;
      expect(workspace.resourceStatus, workspace.cleanupReason ?? '').toBe('CLEANED');
      expect(await f.marker()).toBe(b.deployment.id);
      const action = f.w.tasks.createDeploymentAction(
        f.project.id,
        a.ticket.id,
        undefined,
        a.deployment.id,
      );
      await until(
        () => ['COMPLETED', 'FAILED'].includes(f.w.tasks.action(action.id).status),
        15000,
      );
      expect(f.w.tasks.action(action.id).status).toBe('COMPLETED');
      const restored = f.w.deployments.list(a.ticket.id)[0]!;
      expect(restored.restoredFromId).toBe(a.deployment.id);
      expect(await f.marker()).toBe(restored.id);
      expect(await readFile(join(f.target, 'index.html'), 'utf8')).toBe(before);
      const c = await f.create();
      f.w.cleanup.request(f.project.id);
      await f.w.cleanup.process(f.project.id);
      expect(f.w.deployments.get(b.deployment.id).artifactStatus).toBe('CLEANED');
      expect((await fetch(f.url + '/assets/app-' + b.deployment.id + '.js')).status).toBe(404);
      expect((await fetch(f.url + '/assets/app-' + a.deployment.id + '.js')).status).toBe(200);
      expect(await f.marker()).toBe(c.deployment.id);
      expect(await realpath(registered.servingPath)).toBe(
        join(c.deployment.artifactPath, '.publication/public'),
      );
    } finally {
      await f.close();
    }
  },
  40000,
);

it('restores the previous live pointer after verification failure without modifying the original directory', async () => {
  const f = await setup();
  try {
    const a = await f.create();
    await f.enroll(a.deployment.configHash!);
    const before = await readFile(join(f.target, 'index.html'), 'utf8');
    await writeFile(f.fail, 'fail');
    const action = f.w.tasks.createDeploymentAction(f.project.id, a.ticket.id);
    await until(() => ['COMPLETED', 'FAILED'].includes(f.w.tasks.action(action.id).status), 15000);
    expect(f.w.tasks.action(action.id).status).toBe('FAILED');
    expect(await f.marker()).toBe(a.deployment.id);
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBe(a.deployment.id);
    expect(await readFile(join(f.target, 'index.html'), 'utf8')).toBe(before);
  } finally {
    await f.close();
  }
}, 25000);

it('recovers a complete frozen publication after restart with no source worktree or duplicate publish', async () => {
  const f = await setup();
  try {
    const a = await f.create();
    await f.enroll(a.deployment.configHash!);
    const b = await f.create();
    await f.w.acceptances.request(b.ticket.id, b.deployment.resultId!, b.deployment.id);
    await until(() => f.w.tasks.ticket(b.ticket.id).status === 'DONE');
    f.w.cleanup.request(f.project.id);
    await f.w.cleanup.process(f.project.id);
    expect(
      f.store.db.select().from(workspaces).where(eq(workspaces.id, b.deployment.workspaceId)).get()!
        .resourceStatus,
    ).toBe('CLEANED');
    await f.w.deployments.staticPublications.rollback(b.deployment);
    expect(await f.marker()).toBe(a.deployment.id);
    f.store.db
      .update(projects)
      .set({ currentDeploymentId: a.deployment.id })
      .where(eq(projects.id, f.project.id))
      .run();
    f.store.db
      .update(deployments)
      .set({ status: 'RUNNING', phase: 'PUBLISHING' })
      .where(eq(deployments.id, b.deployment.id))
      .run();
    const restarted = new Deployments(f.store.db, f.root);
    const result = await restarted.execute(
      {
        projectId: f.project.id,
        ticketId: b.ticket.id,
        workspaceId: b.deployment.workspaceId,
        jobId: b.deployment.jobId,
        runId: b.deployment.runId,
      },
      b.deployment.id,
    );
    expect(result.status).toBe('READY');
    expect(await f.marker()).toBe(b.deployment.id);
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBe(b.deployment.id);
  } finally {
    await f.close();
  }
}, 25000);

it('refuses to overwrite an externally changed host pointer and preserves the original repository', async () => {
  const f = await setup();
  try {
    const a = await f.create();
    const registration = await f.enroll();
    const before = await readFile(join(f.target, 'index.html'), 'utf8');
    const outside = join(f.root, 'external-owner');
    await mkdir(outside);
    await writeFile(join(outside, 'index.html'), 'outside owner');
    await rm(registration.servingPath);
    await (await import('node:fs/promises')).symlink(outside, registration.servingPath);
    const action = f.w.tasks.createDeploymentAction(f.project.id, a.ticket.id);
    await until(() => ['COMPLETED', 'FAILED'].includes(f.w.tasks.action(action.id).status), 15000);
    expect(f.w.tasks.action(action.id).status).toBe('FAILED');
    expect(await realpath(registration.servingPath)).toBe(outside);
    expect(await readFile(join(outside, 'index.html'), 'utf8')).toBe('outside owner');
    expect(await readFile(join(f.target, 'index.html'), 'utf8')).toBe(before);
  } finally {
    await f.close();
  }
}, 25000);

it('keeps previous-version bundles available when first enrolling an existing host', async () => {
  const f = await setup();
  try {
    const a = await f.create();
    const b = await f.create();
    await f.enroll();
    expect(await f.marker()).toBe(b.deployment.id);
    expect((await fetch(f.url + '/assets/app-' + a.deployment.id + '.js')).status).toBe(200);
    expect((await fetch(f.url + '/assets/app-' + b.deployment.id + '.js')).status).toBe(200);
    expect(await (await fetch(f.url)).text()).toContain(b.deployment.id);
  } finally {
    await f.close();
  }
}, 25000);

it('interrupts verification back to the previous site and keeps a subsequent explicit retry isolated', async () => {
  const f = await setup();
  try {
    const a = await f.create();
    await f.enroll(a.deployment.configHash!);
    await writeFile(f.verifyGate, 'wait');
    const action = f.w.tasks.createDeploymentAction(f.project.id, a.ticket.id);
    await until(() => f.w.deployments.list(a.ticket.id)[0]!.phase === 'VERIFYING', 15000);
    const candidate = f.w.deployments.list(a.ticket.id)[0]!;
    const state = JSON.parse(
      await readFile(join(candidate.artifactPath, 'static-publication.json'), 'utf8'),
    );
    expect(state.compatibility.map((f: { path: string }) => f.path)).toEqual([
      'assets/app-' + a.deployment.id + '.js',
    ]);
    expect(await f.marker()).toBe(candidate.id);
    const job = f.w.snapshot(f.project.id).jobs.find((j) => j.targetId === action.id)!;
    await f.w.scheduler.interrupt(f.project.id, job.id);
    await until(() => f.w.tasks.job(job.id).status === 'PAUSED');
    expect(await f.marker()).toBe(a.deployment.id);
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBe(a.deployment.id);
    await rm(f.verifyGate);
    await f.w.scheduler.resume(f.project.id, job.id);
    await until(() => ['COMPLETED', 'FAILED'].includes(f.w.tasks.action(action.id).status), 15000);
    expect(f.w.tasks.action(action.id).status).toBe('COMPLETED');
    const retried = f.w.deployments.list(a.ticket.id)[0]!;
    expect(await f.marker()).toBe(retried.id);
    expect(f.w.deployments.get(candidate.id).status).toBe('INTERRUPTED');
    expect(await readFile(join(f.target, 'index.html'), 'utf8')).toContain(a.deployment.id);
    expect(f.w.deployments.list(a.ticket.id)).toHaveLength(3);
  } finally {
    await f.close();
  }
}, 30000);

it('rejects an incomplete private publication before exposing it at the real host', async () => {
  const f = await setup();
  try {
    const a = await f.create();
    await f.enroll();
    await writeFile(f.partial, 'publish only marker');
    const action = f.w.tasks.createDeploymentAction(f.project.id, a.ticket.id);
    await until(() => ['COMPLETED', 'FAILED'].includes(f.w.tasks.action(action.id).status), 15000);
    expect(f.w.tasks.action(action.id).status).toBe('FAILED');
    expect(f.w.deployments.list(a.ticket.id)[0]!.error).toContain('静态候选版本尚未完整发布');
    expect(await f.marker()).toBe(a.deployment.id);
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBe(a.deployment.id);
    expect(await readFile(join(f.target, 'index.html'), 'utf8')).toContain(a.deployment.id);
  } finally {
    await f.close();
  }
}, 25000);

it('does not roll back or certify an interrupted no-verify static publish, and permits an explicit fresh publish', async () => {
  const f = await setup();
  try {
    await f.create();
    await f.enroll();
    const config = {
      ...JSON.parse(f.config),
      verify: false,
      rollback: false,
      url: 'http://127.0.0.1:1/',
    };
    await writeFile(join(f.configDir, 'deploy.json'), JSON.stringify(config));
    await git(f.repositoryPath, ['add', '.workbench/deploy.json']);
    await git(f.repositoryPath, ['commit', '-m', 'Disable test site probes']);
    const { deployment: d } = await f.create();
    expect(await f.marker()).toBe(d.id);
    f.store.db
      .update(deployments)
      .set({ status: 'INTERRUPTED', phase: 'PUBLISHING' })
      .where(eq(deployments.id, d.id))
      .run();
    const restarted = new Deployments(f.store.db, f.root);
    await expect(
      restarted.execute(
        {
          projectId: f.project.id,
          ticketId: d.ticketId,
          workspaceId: d.workspaceId,
          jobId: d.jobId,
          runId: d.runId,
        },
        d.id,
      ),
    ).rejects.toThrow('发布曾中断');
    expect(restarted.get(d.id).status).toBe('FAILED');
    expect(await f.marker()).toBe(d.id);
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBeNull();
    const next = await f.create();
    expect(await f.marker()).toBe(next.deployment.id);
  } finally {
    await f.close();
  }
}, 25000);

it('uses the committed static recipe across script changes without registering another hash', async () => {
  const f = await setup();
  try {
    const a = await f.create();
    await f.enroll(a.deployment.configHash!);
    await writeFile(
      join(f.configDir, 'deploy.json'),
      JSON.stringify({ ...JSON.parse(f.config), deploy: { type: 'static' }, rollback: undefined }),
    );
    await writeFile(
      join(f.configDir, 'static.mjs'),
      f.script +
        `
if (phase==='verify') {
  for (const path of [target,join(artifact,'.publication/public')]) {
    try {await writeFile(join(path,'write-probe'),'x');throw Error('writable release');}
    catch(e){if(e.code!=='EROFS')throw e;}
  }
}`,
    );
    await git(f.repositoryPath, ['commit', '-am', 'Enable static publishing']);
    const b = await f.create();
    expect(await f.marker()).toBe(b.deployment.id);
    const log = await readFile(join(b.deployment.artifactPath, 'deployment.log'), 'utf8');
    expect(log).toContain('[PUBLISHING] static');
    const timings = log
      .split('\n')
      .filter((line) => line.startsWith('[STATIC] '))
      .map((line) => JSON.parse(line.slice(9)));
    expect(timings.map((value) => value.stage)).toEqual(['prepare', 'activate', 'verify']);
    expect(timings[1].verifiedBytes).toBeGreaterThan(0);
    expect(timings[2].publicMs).toBeGreaterThan(0);
    expect((await fetch(f.url + '/assets/app-' + a.deployment.id + '.js')).status).toBe(200);

    // No project rollback command. The managed publisher must restore the pointer.
    await writeFile(f.fail, 'fail');
    const retry = f.w.tasks.createDeploymentAction(f.project.id, b.ticket.id);
    await until(() => f.w.tasks.action(retry.id).status === 'FAILED', 15000);
    expect(f.w.deployments.list(b.ticket.id)[0]!.phase).toBe('ROLLING_BACK');
    expect(await f.marker()).toBe(b.deployment.id);
    expect(f.w.projects.get(f.project.id).currentDeploymentId).toBe(b.deployment.id);
  } finally {
    await f.close();
  }
}, 30000);
