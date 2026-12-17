import { afterEach, expect, test, vi } from 'vitest';

const page = vi.hoisted(() => ({ rendered: [] as { props: Record<string, unknown> }[], mockLoaded: false }));
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render: (element: { props: Record<string, unknown> }) => { page.rendered.push(element); } }) }));
vi.mock('./app.tsx', () => ({ App: () => null }));
vi.mock('./desktop-home.tsx', () => ({ DesktopHome: () => null, isDesktopHome: () => false, pickSurface: () => 'app' }));
vi.mock('./notch.tsx', () => ({ NotchSurface: () => null, isNotchSurface: () => false }));
vi.mock('./mock-app.ts', () => {
  page.mockLoaded = true;
  return { mockAppProps: () => ({ chatApi: 'fake chat' }) };
});

async function loadMain(flag: string) {
  page.rendered.length = 0;
  page.mockLoaded = false;
  vi.stubEnv('VITE_CHAT_MOCK', flag);
  vi.stubGlobal('document', { getElementById: () => ({}) });
  vi.resetModules();
  await import('./main.tsx');
  await vi.waitFor(() => { expect(page.rendered).toHaveLength(1); });
  return page.rendered[0]?.props;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('without VITE_CHAT_MOCK=1 the fake data is never loaded and App gets the real APIs', async () => {
  expect(await loadMain('0')).toEqual({});
  expect(page.mockLoaded).toBe(false);
  expect(await loadMain('')).toEqual({});
  expect(page.mockLoaded).toBe(false);
});

test('with VITE_CHAT_MOCK=1 the mock page still gets the fake APIs', async () => {
  expect(await loadMain('1')).toEqual({ chatApi: 'fake chat' });
  expect(page.mockLoaded).toBe(true);
});
