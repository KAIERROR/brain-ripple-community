import { run } from '@tauri-apps/cli';

const args = process.argv.slice(2);
if (args[0] === 'dev' && process.env.WEB_PORT !== undefined) {
  const port = Number(process.env.WEB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('WEB_PORT 必須是 1 到 65535 之間的整數。');
  }
  const config = {
    build: { devUrl: `http://localhost:${port}` },
    app: { security: { devCsp: { 'connect-src': `'self' ws://localhost:${port}` } } },
  };
  // dev:demo: reuse the demo web server instead of starting Vite, and open as a fixture identity.
  const as = process.env.DEMO_AS;
  // The Vite started below serves the app's own page; the page knows itself by this port (desktop-home.tsx).
  if (as === undefined) process.env.VITE_DESKTOP_HOME_PORT = String(port);
  if (as !== undefined) {
    if (!/^[a-z]+$/.test(as)) throw new Error('DEMO_AS 只能是 alice、bob、carol 這類小寫名稱。');
    config.build.devUrl += `/?as=${as}`;
    config.build.beforeDevCommand = '';
  }
  args.push('--config', JSON.stringify(config));
}
await run(args, 'pnpm tauri');
