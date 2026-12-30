import './zod-csp.ts';
import { createRoot } from 'react-dom/client';

import { App } from './app.tsx';
import { DesktopHome, isDesktopHome, pickSurface } from './desktop-home.tsx';
import { isNotchSurface, NotchSurface } from './notch.tsx';
import './theme.css';
import './style.css';

const container = document.getElementById('root');
if (!container) throw new Error('Missing root element');
// VITE_CHAT_MOCK=1 shows the screens with fake data (mock-app.ts). Keep the dot form: Vite then writes the value in at
// build time, and a production build drops the import with everything behind it (scripts/check-no-mock-in-build.mjs).
const mock = import.meta.env.VITE_CHAT_MOCK === '1';
const surface = pickSurface(isNotchSurface(), isDesktopHome());
if (surface === 'notch') createRoot(container).render(<NotchSurface />);
else if (surface === 'desktop_home') createRoot(container).render(<DesktopHome />);
else if (mock) void import('./mock-app.ts').then(({ mockAppProps }) => { createRoot(container).render(<App {...mockAppProps()} />); });
else createRoot(container).render(<App />);

