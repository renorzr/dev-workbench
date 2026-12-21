import { constants } from 'node:fs';
import { mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { z } from 'zod';
import { Attachments, detectMedia } from './attachments.js';

const pathInput = z.string().min(1).max(400);
const paths = z.array(pathInput).max(48);
const view = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[^/\\\r\n]+$/),
    source: pathInput.optional(),
    variant: z.string().max(1000).optional(),
    files: paths.optional(),
  })
  .strict();
export const imageInput = z
  .object({
    images: z.array(view).min(1).max(12),
    html: z.string().min(1).max(60000).optional(),
    files: paths.optional(),
    width: z.number().int().min(120).max(1920).optional(),
    height: z.number().int().min(100).max(1440).optional(),
    readySelector: z.string().min(1).max(160).optional(),
  })
  .strict();
export const imageTool = {
  type: 'function' as const,
  name: 'workbench_images',
  description:
    '将项目真实图片或离线渲染截图作为图片附件直接发到对话。images 每项填 name（图片名）和 source（仓库内 PNG/JPEG/WebP/GIF 相对路径）。需要渲染时，省略 source，给出共用 html 和 files（仓库相对路径，以 /原路径 访问，含依赖），可用每项 files 追加文件。隔离 Chromium 断网运行 HTML，读取 new URLSearchParams(location.search).get("variant") 区分每项，默认 840×560，异步渲染指定 readySelector 等待可见元素。相同输入复用缓存。返回的图片 Markdown 连续排列可组成相册。',
  inputSchema: z.toJSONSchema(imageInput),
};
export const imageInstructions =
  '\n工作台对话支持直接看图。用户想看外观、截图或对比时，优先使用已有真实图片链接或 workbench_images。三维模型可用项目真实模型和本地依赖离线渲染，批量传 images，各图给出易懂名称。将返回的图片 Markdown 连续放在回复中。简单查看不建站、不做 HTML 附件、不创建 Action 或 Ticket。只有用户需要交互或指定网页时才考虑独立页面。';
const mime: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.gltf': 'model/gltf+json',
  '.glb': 'model/gltf-binary',
  '.bin': 'application/octet-stream',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.html': 'text/html',
  '.wasm': 'application/wasm',
  '.obj': 'text/plain',
  '.mtl': 'text/plain',
};
const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
type Asset = { bytes: Buffer; type: string; digest: string };
async function asset(repo: string, path: string, remaining: number): Promise<Asset> {
  const type = mime[extname(path).toLowerCase()];
  if (!type || path.split('/').some((p) => !p || p.startsWith('.')) || /[\\?#%\0]/.test(path))
    throw Error('仅支持项目内普通素材文件 ' + path);
  const file = resolve(repo, path);
  if (!file.startsWith(repo + sep) || (await realpath(file)) !== file)
    throw Error('不能读取链接或项目外素材');
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      !stat.size ||
      stat.size > remaining ||
      (await realpath('/proc/self/fd/' + fd.fd)) !== file
    )
      throw Error('素材须为普通文件，单次输入总量不超过 48 MiB');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw Error('素材已改变');
      offset += bytesRead;
    }
    if ((await fd.stat()).ctimeMs !== stat.ctimeMs) throw Error('素材已改变');
    return { bytes, type, digest: hash(bytes) };
  } finally {
    await fd.close();
  }
}

// Only browser binaries, runtime libraries and fonts are mounted in the offline namespace.
// Playwright passes only declared file snapshots over its debugging pipe.
async function launch() {
  return chromium.launch({
    executablePath: '/usr/bin/systemd-run',
    ignoreDefaultArgs: true,
    timeout: 12000,
    args: [
      '--user',
      '--scope',
      '--quiet',
      '--property=MemoryMax=1536M',
      '--property=CPUQuota=150%',
      '--property=TasksMax=384',
      '/usr/bin/bwrap',
      '--die-with-parent',
      '--unshare-all',
      '--clearenv',
      '--setenv',
      'HOME',
      '/tmp',
      ...[
        '/usr/lib',
        '/usr/lib64',
        '/usr/share/fonts',
        '/usr/share/fontconfig',
        '/etc/fonts',
        '/usr/bin/timeout',
      ].flatMap((p) => ['--ro-bind', p, p]),
      '--symlink',
      'usr/lib',
      '/lib',
      '--symlink',
      'usr/lib64',
      '/lib64',
      '--ro-bind',
      dirname(chromium.executablePath()),
      '/browser',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--tmpfs',
      '/tmp',
      '--chdir',
      '/tmp',
      '/usr/bin/timeout',
      '-k',
      '2',
      '50',
      '/browser/chrome',
      '--headless',
      '--disable-dev-shm-usage',
      '--no-sandbox',
      '--disable-background-networking',
      '--disable-extensions',
      '--no-first-run',
      '--no-default-browser-check',
      '--renderer-process-limit=3',
      '--enable-unsafe-swiftshader',
      '--user-data-dir=/tmp/profile',
      '--remote-debugging-pipe',
      'about:blank',
    ],
  });
}
type Input = z.infer<typeof imageInput>;
async function capture(
  browser: Browser,
  input: Input,
  variant: string,
  assets: Map<string, Asset>,
) {
  const page = await browser.newPage({
    viewport: { width: input.width ?? 840, height: input.height ?? 560 },
    serviceWorkers: 'block',
  });
  try {
    const url = 'https://preview.invalid/?variant=' + encodeURIComponent(variant);
    let failure = '';
    let transferred = 0;
    let requests = 0;
    page.on('pageerror', (e) => {
      failure ||= e.message.slice(0, 300);
    });
    await page.route('**/*', (route) => {
      if (++requests > 256) {
        failure ||= '截图资源请求过多';
        return route.abort();
      }
      const target = new URL(route.request().url());
      if (target.href === url)
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: input.html! });
      let path: string;
      try {
        path = decodeURIComponent(target.pathname.slice(1));
      } catch {
        return route.abort();
      }
      const file = target.origin === 'https://preview.invalid' && assets.get(path);
      if (file) {
        transferred += file.bytes.length;
        if (transferred > 96 * 1024 ** 2) {
          failure ||= '截图资源重复加载过多';
          return route.abort();
        }
        return route.fulfill({ contentType: file.type, body: file.bytes });
      }
      failure ||= '无法访问未声明资源 ' + target.pathname.slice(0, 160);
      return route.abort();
    });
    page.setDefaultTimeout(6000);
    await page.goto(url);
    if (input.readySelector)
      await page.locator(input.readySelector).first().waitFor({ state: 'visible' });
    const bytes = await page.screenshot({ type: 'png', animations: 'disabled' });
    if (failure) throw Error(failure);
    return bytes;
  } finally {
    await page.close().catch(() => {});
  }
}

let rendering = false;
export async function chatImages(store: Attachments, project: string, repo: string, input: Input) {
  const folder = resolve(store.root, 'data/attachments', z.uuid().parse(project), '.previews');
  const names = new Set(
    input.images.flatMap((i) =>
      i.source ? [i.source] : [...(input.files ?? []), ...(i.files ?? [])],
    ),
  );
  if (names.size > 64) throw Error('每次最多读取 64 个文件');
  const assets = new Map<string, Asset>();
  let remaining = 48 * 1024 ** 2;
  for (const path of names) {
    const a = await asset(repo, path, remaining);
    remaining -= a.bytes.length;
    assets.set(path, a);
  }
  let browser: Browser | undefined;
  let claimed = false;
  const results: string[] = [];
  try {
    for (const item of input.images) {
      const source = item.source ? assets.get(item.source) : undefined;
      const inputs = new Map(
        (item.source ? [item.source] : [...(input.files ?? []), ...(item.files ?? [])]).map((p) => [
          p,
          assets.get(p)!,
        ]),
      );
      if (!source && !input.html) throw Error('请提供 source 图片路径或离线渲染 html');
      if (
        source &&
        (!source.type.startsWith('image/') || detectMedia(source.bytes) !== source.type)
      )
        throw Error('仅支持真实 PNG、JPEG、WebP 或 GIF 图片');
      const ext = source ? extname(item.source!) : '.png';
      const name = item.name.replace(/\.(png|jpe?g|webp|gif)$/i, '') + ext;
      const key = hash(
        JSON.stringify([
          1,
          name,
          source
            ? null
            : [
                chromium.executablePath(),
                input.html,
                input.width,
                input.height,
                input.readySelector,
                item.variant,
              ],
          [...inputs].map(([p, a]) => [p, a.digest]).sort(),
        ]),
      );
      const index = join(folder, key + '.json');
      const cached = await readFile(index, 'utf8')
        .then(async (raw) => {
          const { id, digest } = JSON.parse(raw);
          const file = await store.get(project, id);
          if (
            file.name !== name ||
            !file.type.startsWith('image/') ||
            hash(await readFile(file.path)) !== digest
          )
            return;
          return store.link(file).markdown;
        })
        .catch(() => undefined);
      if (cached) {
        results.push(cached);
        continue;
      }
      if (!source && !browser) {
        if (rendering) throw Error('截图工具正在使用中，请稍后重试');
        rendering = claimed = true;
        browser = await launch();
      }
      const bytes = source?.bytes ?? (await capture(browser!, input, item.variant ?? '', inputs));
      const saved = await store.save(project, name, bytes);
      results.push(saved.markdown);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(index, JSON.stringify({ id: saved.id, digest: hash(bytes) }), {
        mode: 0o600,
      });
    }
    return results;
  } finally {
    await browser?.close().catch(() => {});
    if (claimed) rendering = false;
  }
}
