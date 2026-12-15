import { test, expect, type Page } from '@playwright/test';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { repo } from '../helpers.js';
import { reviewSite } from '../deployment-review-helpers.js';
let root: string;
const sites: Awaited<ReturnType<typeof reviewSite>>[] = [];
test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'immediate-acceptance-browser-'));
  await mkdir('artifacts/browser', { recursive: true });
});
test.afterAll(async () => {
  await Promise.all(sites.map((s) => s.close()));
  await rm(root, { recursive: true, force: true });
});
async function setup(page: Page, name: string, deploy = false) {
  const path = await repo(root, name);
  const site = deploy ? await reviewSite(path, join(root, name + '-runtime')) : null;
  if (site) sites.push(site);
  const project = await (
    await page.request.post('/api/projects', {
      data: {
        name,
        repositoryPath: path,
        reviewBatchSize: 0,
        deploymentMode: deploy ? 'AUTO' : 'NONE',
      },
    })
  ).json();
  const create = async (title: string) => {
    const t = await (
      await page.request.post(`/api/projects/${project.id}/tickets`, {
        data: { title, description: title, executionAuthorization: 'AUTHORIZED' },
      })
    ).json();
    await expect
      .poll(async () => (await (await page.request.get(`/api/tickets/${t.id}`)).json()).status)
      .toBe('REVIEW');
    return await (await page.request.get(`/api/tickets/${t.id}`)).json();
  };
  const ticket = await create('Approved fixed feature');
  await page.goto(`/projects/${project.id}/tickets/${ticket.id}`);
  const panel = page.getByRole('region', { name: '验收与 Git 提交', exact: true });
  await expect(panel.getByRole('button', { name: '验收完成', exact: true })).toBeEnabled();
  return { project, ticket, create, panel, site };
}
test('completes in the click response while a different Ticket remains developing', async ({
  page,
}) => {
  const f = await setup(page, 'Immediate program acceptance');
  const busy = await (
    await page.request.post(`/api/projects/${f.project.id}/tickets`, {
      data: {
        title: 'Busy isolated developer',
        description: 'WAIT',
        executionAuthorization: 'AUTHORIZED',
      },
    })
  ).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/tickets/${busy.id}`)).json()).status)
    .toBe('IN_PROGRESS');
  const response = page.waitForResponse(
    (r) => r.url().endsWith(`/api/tickets/${f.ticket.id}`) && r.request().method() === 'PATCH',
  );
  await f.panel.getByRole('button', { name: '验收完成', exact: true }).click();
  const completed = await response;
  expect(completed.status()).toBe(200);
  expect((await completed.json()).acceptance.status).toBe('COMPLETED');
  await expect(page.locator('.issue-meta').getByText('已完成', { exact: true })).toBeVisible();
  expect((await (await page.request.get(`/api/tickets/${busy.id}`)).json()).status).toBe(
    'IN_PROGRESS',
  );
  await expect(page.getByRole('status').filter({ hasText: '验收确认已提交' })).toBeVisible();
  await page.screenshot({
    path: 'artifacts/browser/immediate-acceptance-completed.png',
    fullPage: true,
  });
  await page.request.post(`/api/tickets/${busy.id}/cancel`, { data: {} });
});
test('keeps the clicked deployment binding when another Ticket replaces the site before the request arrives', async ({
  page,
}) => {
  const f = await setup(page, 'Confirmation bound to version', true);
  const selected = (await (await page.request.get(`/api/projects/${f.project.id}`)).json())
    .currentDeploymentId;
  const other = await f.create('Replacement preview');
  const otherDeployment = (await (await page.request.get(`/api/projects/${f.project.id}`)).json())
    .currentDeploymentId;
  const activate = async (id: string) => {
    const action = await (
      await page.request.post(`/api/deployments/${id}/activate`, { data: {} })
    ).json();
    await expect
      .poll(async () => (await (await page.request.get(`/api/actions/${action.id}`)).json()).status)
      .toBe('COMPLETED');
  };
  await activate(selected);
  await page.reload();
  await expect(f.panel.getByRole('button', { name: '验收完成', exact: true })).toBeEnabled();
  await page.route(`**/api/tickets/${f.ticket.id}`, async (route) => {
    if (route.request().method() === 'PATCH') {
      expect(route.request().postDataJSON().deploymentId).toBe(
        (await (await page.request.get(`/api/projects/${f.project.id}`)).json())
          .currentDeploymentId,
      );
      await activate(otherDeployment);
    }
    await route.continue();
  });
  const response = page.waitForResponse(
    (r) => r.url().endsWith(`/api/tickets/${f.ticket.id}`) && r.request().method() === 'PATCH',
  );
  await f.panel.getByRole('button', { name: '验收完成', exact: true }).click();
  const accepted = await response;
  expect(accepted.status()).toBe(200);
  const record = (await accepted.json()).acceptance;
  expect(record.deploymentId).not.toBe(
    (await (await page.request.get(`/api/projects/${f.project.id}`)).json()).currentDeploymentId,
  );
  await expect(page.locator('.issue-meta').getByText('已完成', { exact: true })).toBeVisible();
  await f.panel.getByText('成果与验收记录', { exact: true }).click();
  await expect(f.panel).toContainText(record.deploymentId.slice(0, 8).toUpperCase());
  expect(
    (await (await page.request.get(f.site!.url + '/.workbench-deployment.json')).json()).ticketId,
  ).toBe(other.id);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({
    path: 'artifacts/browser/immediate-acceptance-bound-mobile.png',
    fullPage: true,
  });
});
test('shows an immediate reason while a primary-workspace writer remains untouched', async ({
  page,
}) => {
  const f = await setup(page, 'Primary writer guard');
  const snapshot = await (await page.request.get(`/api/projects/${f.project.id}/snapshot`)).json();
  const writer = await (
    await page.request.post(`/api/projects/${f.project.id}/actions`, {
      data: {
        description: 'WAIT primary operation',
        executionMode: 'WORKSPACE_WRITE',
        workspaceId: snapshot.workspaces.find((w: { kind: string }) => w.kind === 'PRIMARY').id,
      },
    })
  ).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/actions/${writer.id}`)).json()).status)
    .toBe('RUNNING');
  const response = page.waitForResponse(
    (r) => r.url().endsWith(`/api/tickets/${f.ticket.id}`) && r.request().method() === 'PATCH',
  );
  await f.panel.getByRole('button', { name: '验收完成', exact: true }).click();
  expect((await response).status()).toBe(409);
  await expect(page.locator('.error-banner')).toContainText('直接操作主分支');
  expect((await (await page.request.get(`/api/actions/${writer.id}`)).json()).status).toBe(
    'RUNNING',
  );
  await expect(page.locator('.issue-meta').getByText('待验收', { exact: true })).toBeVisible();
  await page.request.post(`/api/actions/${writer.id}/cancel`, { data: {} });
});

test('retries an existing confirmation against its original deployment while a different preview remains live', async ({
  page,
}) => {
  const f = await setup(page, 'Retry confirmed deployment', true);
  const selected = (await (await page.request.get(`/api/projects/${f.project.id}`)).json())
    .currentDeploymentId;
  const snap = await (await page.request.get(`/api/projects/${f.project.id}/snapshot`)).json();
  const writer = await (
    await page.request.post(`/api/projects/${f.project.id}/actions`, {
      data: {
        description: 'WAIT primary operation',
        executionMode: 'WORKSPACE_WRITE',
        workspaceId: snap.workspaces.find((w: { kind: string }) => w.kind === 'PRIMARY').id,
      },
    })
  ).json();
  await expect
    .poll(async () => (await (await page.request.get(`/api/actions/${writer.id}`)).json()).status)
    .toBe('RUNNING');
  const failed = await page.request.patch(`/api/tickets/${f.ticket.id}`, {
    data: { status: 'DONE', resultId: f.ticket.currentResultId, deploymentId: selected },
  });
  expect(failed.status()).toBe(409);
  await page.request.post(`/api/actions/${writer.id}/cancel`, { data: {} });
  await expect
    .poll(async () => (await (await page.request.get(`/api/actions/${writer.id}`)).json()).status)
    .toBe('CANCELLED');
  const other = await f.create('Other preview after failed confirmation');
  await page.reload();
  await expect(f.panel.getByRole('button', { name: '重试验收提交', exact: true })).toBeEnabled();
  await f.panel.getByText('成果与验收记录', { exact: true }).click();
  await expect(f.panel).toContainText(selected.slice(0, 8).toUpperCase());
  const response = page.waitForResponse(
    (r) => r.url().endsWith(`/api/tickets/${f.ticket.id}`) && r.request().method() === 'PATCH',
  );
  await f.panel.getByRole('button', { name: '重试验收提交', exact: true }).click();
  const accepted = await response;
  expect(accepted.status()).toBe(200);
  expect((await accepted.json()).acceptance.deploymentId).toBe(selected);
  expect(
    (await (await page.request.get(f.site!.url + '/.workbench-deployment.json')).json()).ticketId,
  ).toBe(other.id);
});
