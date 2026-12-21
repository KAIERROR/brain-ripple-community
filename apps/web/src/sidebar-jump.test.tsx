import { beforeEach, expect, test, vi } from 'vitest';

import { openPage } from './test-page.ts';

// React looks for a page when it loads, so the test loads it after openPage.
beforeEach(() => { vi.resetModules(); });

test('側欄點擊次數 in settings scrolls to its section', async () => {
  const page = openPage('#/settings');
  const section = { scrollIntoView: vi.fn() };
  const looked: string[] = [];
  Object.assign(document, { getElementById: (id: string) => { looked.push(id); return id === 'nav-clicks' ? section : null; } });
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run(); return 0; });
  const { createRoot } = await import('react-dom/client');
  const { Sidebar } = await import('./sidebar.tsx');
  const onNavigate = vi.fn();
  const root = createRoot(page.root);
  try {
    root.render(<Sidebar route={{ view: 'settings' }} section="settings" me="usr_alice" channels={[]} dms={[]} members={new Map()}
      unread={new Map()} companyAgents={[]} onNavigate={onNavigate} />);
    await vi.waitFor(() => { page.press('側欄點擊次數'); });
    expect(onNavigate).toHaveBeenLastCalledWith({ view: 'settings' });
    expect(looked).toEqual(['nav-clicks']);
    expect(section.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
  } finally {
    root.unmount();
  }
});
