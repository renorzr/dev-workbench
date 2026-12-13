import { chromium } from '@playwright/test';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const origin = process.env.WORKBENCH_ORIGIN ?? 'https://workbench-local.awsdev.renorzr.top';
const token = (await readFile(resolve('data/access-token'), 'utf8')).trim();
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const failures = [];
  page.on('pageerror', (e) => failures.push(e.message));
  const response = await page.goto(`${origin}/#access=${encodeURIComponent(token)}`);
  await page.getByRole('heading', { name: '每个想法，都有下一步。' }).waitFor({ timeout: 15000 });
  await page.locator('.local-indicator').getByText('实时连接已建立').waitFor({ timeout: 10000 });
  const status = await page.evaluate(async () => ({
    apiStatus: (await fetch('/api/projects')).status,
    tokenReadable: document.cookie.includes('wb_session='),
    hash: location.hash,
  }));
  if (status.apiStatus !== 200 || status.tokenReadable || status.hash || failures.length)
    throw new Error(JSON.stringify({ status, failures }));
  await mkdir(resolve('artifacts/browser'), { recursive: true });
  await page.screenshot({ path: 'artifacts/browser/https-dashboard.png', fullPage: true });
  const result = {
    verifiedAt: new Date().toISOString(),
    origin,
    pageStatus: response.status(),
    apiStatus: status.apiStatus,
    webSocket: true,
    credentialCookieHttpOnly: true,
    consoleErrors: failures,
  };
  await writeFile(resolve('artifacts/preview-verification.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
