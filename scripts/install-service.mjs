import { mkdir, writeFile, readFile, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const root = resolve('.'),
  data = resolve(root, 'data'),
  unitDir = resolve(homedir(), '.config/systemd/user');
const aaExec = '/usr/bin/aa-exec',
  appArmorParser = '/usr/sbin/apparmor_parser',
  profileName = 'dev-workbench-codex',
  profileSource = resolve(root, 'deploy/dev-workbench-codex.apparmor'),
  profileTarget = `/etc/apparmor.d/${profileName}`;
await access(aaExec);
execFileSync(appArmorParser, ['-Q', '-K', '-I', '/etc/apparmor.d', profileSource], {
  stdio: 'inherit',
});
execFileSync(
  'sudo',
  [
    '-n',
    '/usr/bin/install',
    '-o',
    'root',
    '-g',
    'root',
    '-m',
    '0644',
    profileSource,
    profileTarget,
  ],
  { stdio: 'inherit' },
);
execFileSync('sudo', ['-n', appArmorParser, '-r', profileTarget], { stdio: 'inherit' });
execFileSync(aaExec, ['-p', profileName, '--', '/usr/bin/unshare', '-Ur', 'true'], {
  stdio: 'inherit',
});
await mkdir(data, { recursive: true });
await mkdir(unitDir, { recursive: true });
const tokenPath = resolve(data, 'access-token');
let token;
try {
  token = (await readFile(tokenPath, 'utf8')).trim();
} catch {
  token = randomBytes(32).toString('hex');
  await writeFile(tokenPath, token + '\n', { mode: 0o600 });
}
const origin = process.env.WORKBENCH_ORIGIN ?? 'https://workbench-local.awsdev.renorzr.top';
let codexBinary;
for (const candidate of process.env.WORKBENCH_CODEX_BIN
  ? [process.env.WORKBENCH_CODEX_BIN]
  : [resolve(homedir(), '.local/bin/codex'), 'codex']) {
  try {
    const version = execFileSync(candidate, ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    }).trim();
    if (!/^codex-cli\s+\d+\./.test(version))
      throw new Error(`不是 Codex CLI：${candidate} (${version})`);
    codexBinary = candidate;
    break;
  } catch (error) {
    if (process.env.WORKBENCH_CODEX_BIN) throw error;
  }
}
if (!codexBinary) throw new Error('找不到有效的 Codex CLI，请设置 WORKBENCH_CODEX_BIN 的绝对路径');
if (codexBinary === 'codex') {
  for (const directory of (process.env.PATH ?? '').split(':')) {
    const candidate = resolve(directory, 'codex');
    try {
      await access(candidate);
      codexBinary = candidate;
      break;
    } catch {}
  }
}
await writeFile(
  resolve(data, 'service.env'),
  `NODE_ENV=production\nPORT=4310\nWORKBENCH_ORIGIN=${origin}\nWORKBENCH_TOKEN=${token}\nWORKBENCH_SANDBOX=danger-full-access\nWORKBENCH_CODEX_BIN=${JSON.stringify(codexBinary)}\n`,
  { mode: 0o600 },
);
const path = [
  resolve(homedir(), '.local/bin'),
  dirname(process.execPath),
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
].join(':');
await writeFile(
  resolve(unitDir, 'dev-workbench.service'),
  `[Unit]\nDescription=AI Development Workbench\nAfter=network.target\n\n[Service]\nType=simple\nWorkingDirectory=${root}\nEnvironment=PATH=${path}\nEnvironmentFile=${data}/service.env\nExecStart=${aaExec} -p ${profileName} -- ${process.execPath} ${root}/dist/server/index.js\nRestart=on-failure\nRestartSec=3\nTimeoutStopSec=45\nKillMode=control-group\n\n[Install]\nWantedBy=default.target\n`,
);
execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
execFileSync('systemctl', ['--user', 'enable', '--now', 'dev-workbench.service'], {
  stdio: 'inherit',
});
console.log('Service installed: dev-workbench.service; loopback port 4310.');
console.log(`Codex CLI executable: ${codexBinary}`);
console.log(`AppArmor profile: ${profileName}; inherited by project runtimes and test processes.`);
