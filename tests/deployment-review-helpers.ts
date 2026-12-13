import { createServer } from 'node:http';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { git } from '../apps/server/src/infrastructure/git.js';
export async function reviewSite(repositoryPath: string, root: string) {
  const site = join(root, 'preview-site');
  await mkdir(site, { recursive: true });
  const fail = join(root, 'fail-verify'),
    builds = join(root, 'build-count');
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url!, 'http://localhost');
      const path = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      if (!['index.html', '.workbench-deployment.json'].includes(path)) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('Content-Type', path.endsWith('.json') ? 'application/json' : 'text/html');
      res.end(await readFile(join(site, path)));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const script = `import{readFile,writeFile,copyFile,mkdir,access}from'node:fs/promises';import{join}from'node:path';
const site=${JSON.stringify(site)},fail=${JSON.stringify(fail)},builds=${JSON.stringify(builds)},a=process.env.WORKBENCH_ARTIFACT_DIR,phase=process.argv[2];
if(phase==='build'){await writeFile(builds,String(Number(await readFile(builds,'utf8').catch(()=>0))+1));await writeFile(join(a,'index.html'),'<html>Verified preview</html>');}
if(phase==='deploy'){await mkdir(join(a,'before'),{recursive:true});for(const f of ['index.html','.workbench-deployment.json'])await copyFile(join(site,f),join(a,'before',f)).catch(()=>{});await copyFile(join(a,'index.html'),join(site,'index.html'));await copyFile(process.env.WORKBENCH_DEPLOYMENT_MANIFEST,join(site,'.workbench-deployment.json'));}
if(phase==='verify'){if(await access(fail).then(()=>true,()=>false))throw Error('test verification failed');if(!(await(await fetch(process.env.WORKBENCH_DEPLOY_URL)).text()).includes('Verified preview'))throw Error('wrong preview');}
if(phase==='rollback')for(const f of ['index.html','.workbench-deployment.json'])await copyFile(join(a,'before',f),join(site,f)).catch(()=>{});
`;
  const configDir = join(repositoryPath, '.workbench');
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, 'local.mjs'), script);
  await writeFile(
    join(configDir, 'deploy.json'),
    JSON.stringify({
      version: 1,
      url,
      artifactExecution: true,
      scripts: ['local.mjs'],
      timeoutSeconds: 10,
      build: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/local.mjs" build',
      deploy: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/local.mjs" deploy',
      verify: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/local.mjs" verify',
      rollback: 'node "$WORKBENCH_DEPLOY_SCRIPTS_DIR/local.mjs" rollback',
    }),
  );
  await git(repositoryPath, ['add', '-f', '--', '.workbench']);
  await git(repositoryPath, ['commit', '-m', 'Configure versioned Ticket deployment']);
  return {
    url,
    site,
    fail,
    builds,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
