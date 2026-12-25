import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

import { contentSecurityPolicy } from './src/csp.ts';

const port = Number(process.env['WEB_PORT'] ?? '5173');
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('WEB_PORT 必須是 1 到 65535 之間的整數。');
}

const apiPort = Number(process.env['API_PORT'] ?? '4310');
if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) {
  throw new Error('API_PORT 必須是 1 到 65535 之間的整數。');
}
// ws: the realtime gateway (/api/realtime) shares the same-origin proxy, so the session cookie is sent.
const proxy = { '/api': { target: `http://127.0.0.1:${apiPort}`, ws: true } };

export { contentSecurityPolicy };
const cspMode = process.env['WEB_CSP'] ?? 'enforce';
if (!['enforce', 'report-only', 'off'].includes(cspMode)) throw new Error('WEB_CSP 只能是 enforce、report-only 或 off。');
const cspReportPath = '/__csp-report';
const cspReportFile = process.env['CSP_REPORT_FILE'];

function cspPlugin(): Plugin {
  return {
    name: 'content-security-policy',
    configurePreviewServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url === cspReportPath && request.method === 'POST') {
          let body = '';
          request.setEncoding('utf8');
          request.on('data', (chunk: string) => { if (body.length < 20_000) body += chunk; });
          request.on('end', () => {
            try {
              const report = (JSON.parse(body) as { 'csp-report'?: Record<string, unknown> })['csp-report'] ?? {};
              const line = JSON.stringify({ directive: report['violated-directive'], blocked: report['blocked-uri'],
                page: report['document-uri'], source: report['source-file'], line: report['line-number'] });
              server.config.logger.warn('CSP violation: ' + line);
              if (cspReportFile) appendFileSync(cspReportFile, line + '\n');
            } catch {
              server.config.logger.warn('CSP violation: (unreadable report)');
              if (cspReportFile) appendFileSync(cspReportFile, JSON.stringify({ unreadable: true }) + '\n');
            }
            response.statusCode = 204;
            response.end();
          });
          return;
        }
        if (cspMode !== 'off') {
          response.setHeader(cspMode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only',
            contentSecurityPolicy + '; report-uri ' + cspReportPath);
        }
        next();
      });
    },
  };
}

// WEB_PAGE=parts adds the page with every shared part to a build that is already there (`serve:built` with VITE_CHAT_MOCK=1).
const partsPage = process.env['WEB_PAGE'] === 'parts'
  ? { emptyOutDir: false, rollupOptions: { input: fileURLToPath(new URL('./parts/index.html', import.meta.url)) } } : {};

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    cspPlugin(),
    {
      name: 'web-port-hint',
      configureServer(server) {
        server.httpServer?.once('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'EADDRINUSE') {
            server.config.logger.error(`埠 ${port} 已被占用。請設定 WEB_PORT 後重新啟動。`);
          }
        });
      },
    },
  ],
  clearScreen: false,
  server: { host: 'localhost', port, strictPort: true, proxy },
  preview: { proxy },
  build: { target: 'safari16', outDir: 'dist', emptyOutDir: true, ...partsPage },
});
