import { test, expect } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../helpers.js';
function wav() {
  const b = Buffer.alloc(16044);
  b.write('RIFF');
  b.writeUInt32LE(16036, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(16000, 40);
  for (let i = 0; i < 8000; i++) b.writeInt16LE(Math.round(5000 * Math.sin(i * 0.32)), 44 + 2 * i);
  return b;
}
test('independent segmentation, draft reload, fixed result and asset links', async ({ page }) => {
  test.setTimeout(50000);
  const root = await mkdtemp(join(tmpdir(), 'studio-'));
  let fixtureId = '';
  try {
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'Studio example', deploymentMode: 'NONE', repositoryPath: await repo(root) },
      })
    ).json();
    fixtureId = project.id;
    const base = '/api/projects/' + project.id + '/studio',
      url = '/projects/' + project.id + '/';
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url + 'assets');
    await page.getByRole('button', { name: '新建资产' }).click();
    await page
      .locator('input[type=file]')
      .setInputFiles({ name: 'cut.wav', mimeType: 'audio/wav', buffer: wav() });
    await page.getByRole('button', { name: '保存资产' }).click();
    await expect(page.locator('audio')).toBeVisible();
    const asset = (await (await page.request.get(base)).json()).assets[0];
    const res = await page.request.get(base + '/assets/' + asset.id + '/media', {
      headers: { Range: 'bytes=0-31' },
    });
    expect(res.status()).toBe(206);
    expect((await res.body()).length).toBe(32);
    await page.getByPlaceholder('填写或点选目标标识').fill('clip-03');
    await page.getByRole('button', { name: '打开工具', exact: true }).click();
    await expect(page.locator('canvas')).toBeVisible();
    await page.getByLabel('切分点（毫秒）').fill('450');
    await expect(page.getByText('已保存', { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel('切分点（毫秒）')).toHaveValue('450');
    await page.getByRole('button', { name: '试听后段' }).click();
    await expect
      .poll(() => page.locator('audio').evaluate((a) => (a as HTMLAudioElement).currentTime))
      .toBeGreaterThan(0.45);
    await page.setViewportSize({ width: 390, height: 860 });
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBeLessThanOrEqual(390);
    await page.getByRole('button', { name: '确认当前值' }).click();
    await page.getByRole('button', { name: '保存为资产版本' }).click();
    await expect(page.getByText(/已提交 · 已确认/)).toBeVisible();
    const latest = await (
      await page.request.get(base + '/assets/' + asset.id + '/versions/2')
    ).json();
    expect(latest.values['clip-03']).toMatchObject({ value: 450, human: true });
    const old = await (await page.request.get(base + '/assets/' + asset.id + '/versions/1')).json();
    expect(old.values).toEqual({});
    expect(errors).toEqual([]);
  } finally {
    if (/^[a-f0-9-]{36}$/.test(fixtureId))
      await rm(join(process.cwd(), 'data', 'studio', fixtureId), { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
test('AI workset shows uncertain items by default and pages only receive their active item', async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), 'studio-'));
  try {
    const project = await (
      await page.request.post('/api/projects', {
        data: { name: 'Studio review', deploymentMode: 'NONE', repositoryPath: await repo(root) },
      })
    ).json();
    const base = '/api/projects/' + project.id + '/studio';
    const asset = await (
      await page.request.post(base + '/assets', { data: { name: 'Script', kind: 'text' } })
    ).json();
    const session = await (
      await page.request.post(base + '/sessions', {
        data: {
          title: 'Human review',
          temporaryTool: {
            id: 'my-demo',
            version: '1',
            description: 'demo',
            name: 'demo',
            html: `<script>onmessage=e=>{document.body.textContent=e.data.item.target;parent.postMessage({type:'workbench:draft',value:'user edit'},'*')}</script><body>starting</body>`,
          },
          items: [
            { assetId: asset.id, version: 1, target: 'check-this', suggestion: 'default' },
            {
              assetId: asset.id,
              version: 1,
              target: 'known-good',
              automatic: true,
              suggestion: 'keep',
            },
          ],
        },
      })
    ).json();
    await page.goto('/projects/' + project.id + '/collaboration/' + session.id);
    await expect(page.getByText('known-good')).toHaveCount(0);
    await expect(page.frameLocator('iframe').locator('body')).toHaveText('check-this');
    await expect(page.getByText('已保存', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '确认当前值' }).click();
    await page.getByRole('button', { name: '保存为资产版本' }).click();
    await expect(page.getByText(/已提交 · 已确认/)).toBeVisible();
    const latest = await (
      await page.request.get(base + '/assets/' + asset.id + '/versions/2')
    ).json();
    expect(latest.values['check-this'].value).toBe('user edit');
    expect(latest.values['known-good'].value).toBe('keep');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
