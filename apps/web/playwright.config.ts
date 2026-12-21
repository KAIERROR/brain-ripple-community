import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defineConfig } from '@playwright/test';

import { filesIn, filesOfPart, group } from '../../scripts/ci-part.mjs';

const port = process.env['WEB_PORT'] ?? '5184';
const apiPort = process.env['API_PORT'] ?? '4311';
const url = `http://localhost:${port}`;
const ports = { WEB_PORT: port, API_PORT: apiPort };
const useDemo = process.env['PLAYWRIGHT_USE_DEMO'] === '1';
const mockWebPort = process.env['MOCK_WEB_PORT'] ?? String(Number(port) + 2);
// A browser that was never here opens on the 幕僚 conversation (src/staff-start.tsx). The tests start as one that was,
// so they open on the home page; staff-start.spec.ts tests the first time.
const hereBefore = { cookies: [], origins: [url, `http://localhost:${mockWebPort}`].map(origin =>
  ({ origin, localStorage: [{ name: 'br-staff-start-opened', value: '1' }] })) };
const live = process.env['LIVE_AI'] === '1';
// The web app is served built (vite build + vite preview: one bundle), not by the Vite dev server. On the shared CI
// runners every sign-in loads the app twice, and the dev server sends some 190 modules each time: under load that
// took 4 to 7 seconds and ran past the sign-in check's 5 (e2e runs 47570084239, 47562387694). E2E_WEB_DEV=1 uses
// the dev server instead, for debugging with hot reload.
const web = process.env['E2E_WEB_DEV'] === '1' ? 'pnpm dev' : 'pnpm serve:built';
const cspReports = process.env['CSP_REPORT_FILE'] ?? join(tmpdir(), `brain-ripple-e2e-csp-${port}.jsonl`);
if (!useDemo) process.env['CSP_REPORT_FILE'] = cspReports;

const membershipSpecs = ['members', 's5t-04b', 's6p-06', 's6p-20b', 's6p-24', 's6p-58', 's6p-145'].map((name) => `**/${name}.spec.ts`);
// These create invitations and count the home page, so nothing else may change them meanwhile.
membershipSpecs.push('**/home-company.spec.ts', '**/members-home.spec.ts');
// This one invites and removes people too.
membershipSpecs.push('**/people-access.spec.ts');
// Invites people, changes their tier, and counts Alice's home page.
membershipSpecs.push('**/home-member-requests.spec.ts');
// A folder preview goes stale when anyone's membership or access changes, so nothing else may run beside this one.
membershipSpecs.push('**/kb-folder-setup.spec.ts');
const testIgnore = [...(useDemo ? ['**/agent-thread.spec.ts', '**/this-mac.spec.ts', '**/k5-human-click.spec.ts'] : ['**/agents.spec.ts']), ...(live ? [] : ['**/live-s4a.spec.ts', '**/live-s4b.spec.ts'])];

// CI: this machine's share of the specs (E2E_PART=1/2, scripts/ci-part.mjs). Not --shard: `main` is a dependency of
// `membership`, and Playwright runs dependencies in full on every shard. The membership specs stay together.
const part = process.env['E2E_PART'];
function projectsOfPart() {
  const folder = new URL('./e2e/', import.meta.url);
  const glob = (file: string) => '**/' + file;
  const specs = filesIn(folder, '.spec.ts').filter(file => !testIgnore.includes(glob(file)));
  const membership = specs.filter(file => membershipSpecs.includes(glob(file)));
  const groups = specs.filter(file => !membership.includes(file)).map(file => group(folder, [file]));
  const mine = filesOfPart([...groups, group(folder, membership)], part ?? '').map(glob);
  const main = mine.filter(file => !membershipSpecs.includes(file));
  return projects.filter(({ name }) => name !== 'membership' || main.length < mine.length)
    .map(project => project.name === 'main' ? { ...project, testMatch: main } : project);
}
const projects = [
  { name: 'join', testMatch: '**/join.setup.ts' },
  // A project's own testIgnore replaces the one below, so it is repeated here.
  { name: 'main', dependencies: ['join'], testIgnore: [...testIgnore, ...membershipSpecs] },
  { name: 'membership', dependencies: ['main'], testMatch: membershipSpecs, workers: 1 },
];

export default defineConfig({
  testDir: './e2e',
  // E2E_SCREENSHOTS=1: the page as each test left it, in test-results/. CI keeps them, so a review can see the pages.
  use: { baseURL: url, browserName: 'chromium', storageState: hereBefore, screenshot: process.env['E2E_SCREENSHOTS'] === '1' ? 'on' : 'off' },
  metadata: { webUrl: url, mockUrl: `http://localhost:${mockWebPort}/` },
  // Demo runs: every fixture person joins, and permissions are confirmed, before the first test (e2e/demo-setup.ts).
  // Fixture runs: no unexpected CSP violation (e2e/csp-guard.ts).
  globalSetup: useDemo ? './e2e/demo-setup.ts' : './e2e/csp-guard.ts',
  testIgnore,
  ...(useDemo ? {} : { projects: part === undefined ? projects : projectsOfPart() }),
  ...(useDemo ? {} : { webServer: [
    {
      command: 'pnpm --filter @brain-ripple/api exec node --experimental-strip-types test/desktop-fixture.ts',
      env: ports,
      url: `http://127.0.0.1:${apiPort}/health`,
      reuseExistingServer: false,
    },
    { command: web, env: { ...ports, CSP_REPORT_FILE: cspReports }, url, reuseExistingServer: false, timeout: 120_000 },
    {
      command: web, env: { WEB_PORT: mockWebPort, API_PORT: apiPort, VITE_CHAT_MOCK: '1', CSP_REPORT_FILE: cspReports },
      url: `http://localhost:${mockWebPort}`, reuseExistingServer: false, timeout: 120_000,
    },
  ] }),
});
