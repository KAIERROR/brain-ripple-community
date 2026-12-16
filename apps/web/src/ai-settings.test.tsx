import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';

import { AiConnectionCard } from './ai-settings.tsx';

test.each([
  ['missing', '官方安裝說明'],
  ['signed_out', '在終端機登入'],
  ['personal', '已登入（個人帳號）'],
  ['company', '已登入（公司帳號）'],
  ['api_key', '目前使用 API 金鑰'],
] as const)('shows the desktop action for %s', (status, label) => {
  expect(renderToStaticMarkup(<AiConnectionCard engine="claude" status={status} desktop onLogin={vi.fn()} />))
    .toContain(label);
});

test('a program the app cannot find is named, never shown as signed in', () => {
  const html = renderToStaticMarkup(<AiConnectionCard engine="claude" status="missing" desktop onLogin={vi.fn()} />);
  expect(html).toContain('找不到 claude');
  expect(html).not.toContain('已登入');
  expect(renderToStaticMarkup(<AiConnectionCard engine="codex" status="missing" desktop onLogin={vi.fn()} />)).toContain('找不到 codex');
});

test('an unsigned program is refused, never shown as signed in, with the official installer for claude', () => {
  const claude = renderToStaticMarkup(<AiConnectionCard engine="claude" status="unsigned" desktop onLogin={vi.fn()} />);
  expect(claude).toContain('不是 Anthropic 官方簽章的版本');
  expect(claude).toContain('官方安裝說明');
  expect(claude).not.toContain('已登入');
  expect(claude).not.toContain('在終端機登入');
  const codex = renderToStaticMarkup(<AiConnectionCard engine="codex" status="unsigned" desktop onLogin={vi.fn()} />);
  expect(codex).toContain('請重新安裝 Brain Ripple');
});

test('web only provides the terminal command and a copy button', () => {
  const html = renderToStaticMarkup(<AiConnectionCard engine="codex" status="signed_out" desktop={false} onLogin={vi.fn()} />);
  expect(html).toContain('codex login');
  expect(html).toContain('複製');
  expect(html).not.toContain('在終端機登入');
});
