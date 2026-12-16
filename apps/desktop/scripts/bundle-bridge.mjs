import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = process.argv[2] ?? root + 'src-tauri/resources/bridge';
await rm(out, { recursive: true, force: true });
await build({
  input: fileURLToPath(new URL('../../bridge/src/cli.ts', import.meta.url)),
  platform: 'node',
  // The SDK's bundled Claude Code binaries are not needed: runs use the user's own `claude`.
  external: [/^@anthropic-ai\/claude-agent-sdk-(darwin|linux|win32)/],
  output: { file: out + '/bridge.mjs', format: 'esm', codeSplitting: false, minify: false },
  logLevel: 'warn',
});
console.log('bundled Brain Bridge → src-tauri/resources/bridge/bridge.mjs');
