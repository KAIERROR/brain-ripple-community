import { beforeEach, expect, test, vi } from 'vitest';

import { openPage } from './test-page.ts';

// React looks for a page when it loads, so the test loads it after openPage.
beforeEach(() => { vi.resetModules(); });

test('側欄點擊次數 in settings scrolls to its section; a home item picks its column and scrolls nothing', async () => {
  const page = openPage('#/settings');
  const section = { scrollIntoView: vi.fn() };
  const looked: string[] = [];
  Object.assign(document, { getElementById: (id: string) => { looked.push(id); return id === 'nav-clicks' ? section : null; } });
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run(); return 0; });
  const { createRoot } = await import('react-dom/client');
  const { Sidebar } = await import('./sidebar.tsx');
  const onNavigate = vi.fn();
  const onHomeColumn = vi.fn();
  const root = createRoot(page.root);
  const show = (view: 'settings' | 'home') => {
    root.render(<Sidebar route={{ view }} section={view} me="usr_alice" channels={[]} dms={[]} members={new Map()}
      unread={new Map()} companyAgents={[]} onNavigate={onNavigate} onHomeColumn={onHomeColumn} />);
  };
  try {
    show('settings');
    await vi.waitFor(() => { page.press('側欄點擊次數'); });
    expect(onNavigate).toHaveBeenLastCalledWith({ view: 'settings' });
    expect(looked).toEqual(['nav-clicks']);
    expect(section.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
    expect(onHomeColumn).not.toHaveBeenCalled();

    show('home');
    await vi.waitFor(() => { page.press('進行中'); });
    expect(onHomeColumn).toHaveBeenCalledWith('doing');
    expect(looked).toEqual(['nav-clicks']);
  } finally {
    root.unmount();
  }
});
