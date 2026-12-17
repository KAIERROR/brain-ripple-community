import { test } from '@playwright/test';
import { joinPeople } from './demo-setup.ts';

const people = ['default', 'alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace', 'heidi', 'gina', 'ivan', 'judy', 'lena', 'mina'];

test('測試身分先全部加入公司', async ({ browser, baseURL }) => {
  // Fourteen sign-ins, each with its own 60 s limit (demo-setup.ts): the default 30 s would fail all specs on a busy runner.
  test.setTimeout(10 * 60_000);
  if (!baseURL) throw new Error('join setup needs use.baseURL');
  await joinPeople(browser, baseURL, people);
});
