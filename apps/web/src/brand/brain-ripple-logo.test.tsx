import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';

import { BrainRippleLogo, RippleMark } from './brain-ripple-logo.tsx';

test('the rail mark is the Ripple image, decorative unless titled', () => {
  const plain = renderToStaticMarkup(<RippleMark size={30} />);
  // React 19 puts a <link rel="preload"> for the image in front; the mark itself is the <img>.
  expect(plain).toMatch(/<img class="br-mark" src="[^"]*ripple-logo-256[^"]*" width="30" height="30" alt="" aria-hidden="true"\/>$/);
  expect(plain).not.toContain('<svg');
  const titled = renderToStaticMarkup(<RippleMark title="Brain Ripple" />);
  expect(titled).toContain('alt="Brain Ripple"');
  expect(titled).not.toContain('aria-hidden');
});

test('the sign-in logo carries the same image next to the wordmark, and no drawn ripple', () => {
  const logo = renderToStaticMarkup(<BrainRippleLogo />);
  expect(logo).toMatch(/<image href="[^"]*ripple-logo-256[^"]*"/);
  expect(logo).not.toContain('<path');
});
