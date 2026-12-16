import { chromium, type Browser, type FullConfig } from '@playwright/test';

/**
 * The default export: PLAYWRIGHT_USE_DEMO=1 only (agents.spec on dev:demo); join.setup.ts shares joinPeople. The demo seed has no members: each fixture person joins on
 * their first sign-in, and that join marks the workspace's permissions pending until OpenFGA confirms it. Until
 * then every tenant-permission check in the workspace answers 503 UNAVAILABLE (retryable, fail closed). The demo
 * Bridges sign Alice and Bob in on their own schedule, so under CI load a join could land in the middle of the first
 * test (runs 47610292829: /api/me 503 parsed as meView; 47627898924: PUT /position 503). Joining everyone here,
 * and waiting until /api/me answers 200 for each, keeps joins and the startup rebuild out of the tests.
 */
const people = ['alice', 'bob', 'carol'] as const;
const deadlineMs = 60_000;

/** Signs each person in once and waits until /api/me answers 200: joined, and the workspace confirmed. */
export async function joinPeople(browser: Browser, baseURL: string, who: readonly string[]) {
  for (const person of who) {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    await page.goto('/?as=' + person);
    await page.getByRole('button', { name: '用 Google 帳號登入' }).click();
    const deadline = Date.now() + deadlineMs;
    for (let status = 0; status !== 200;) {
      if (Date.now() > deadline) throw new Error(`join: /api/me for ${person} answered ${String(status)}, not 200`);
      await page.waitForTimeout(250);
      status = (await context.request.get('/api/me')).status();
    }
    await context.close();
  }
}

export default async function demoSetup(config: FullConfig) {
  const baseURL = config.projects[0]?.use.baseURL;
  if (!baseURL) throw new Error('demo setup needs use.baseURL');
  const browser = await chromium.launch();
  try {
    await joinPeople(browser, baseURL, people);
  } finally {
    await browser.close();
  }
}
