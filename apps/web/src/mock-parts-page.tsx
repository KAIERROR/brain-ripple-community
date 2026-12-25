// The script of parts/index.html: every shared part on one page, with made-up words. The dev server has it at /parts/;
// `serve:built` adds it with VITE_CHAT_MOCK=1. The app that is shipped has no such page.
import './zod-csp.ts';
import { createRoot } from 'react-dom/client';

import { MockParts } from './mock-parts.tsx';
import './theme.css';
import './style.css';

const container = document.getElementById('root');
if (!container) throw new Error('Missing root element');
createRoot(container).render(<MockParts />);
