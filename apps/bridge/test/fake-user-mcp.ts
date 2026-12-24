// A fake MCP server for user-mcp-connect.test.ts, started by the Bridge as the user's own would be. argv: a file to
// write to (its environment, its child's pid and the answer to its sampling request), then what it does wrong. 'alone' at the
// end: without the child below, for a test that opens many servers and does not look at how they end.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, fstatSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [, , out = '', fault = ''] = process.argv;
// Both end by themselves after two minutes: a test that failed leaves nothing running.
setTimeout(() => { process.exit(); }, 120_000);
// A child of its own that ignores a polite stop, as some servers leave behind: the Bridge waits two seconds, then kills it.
const child = process.argv.at(-1) === 'alone' ? undefined
  : spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log("ready"); setTimeout(() => {}, 120000)'],
    { stdio: ['ignore', 'pipe', 'ignore'] });
const seen: Record<string, unknown> = {
  env: process.env, pid: process.pid, cwd: process.cwd(), child: child?.pid, argv0: process.argv0,
  stderrIsDropped: fstatSync(2).rdev === statSync('/dev/null').rdev,
};
// Put in place whole: the file is saved twice, and the test may read it during the second time. The part file is this
// process's own: servers of one test that write to the same file must not rename each other's away, which ends one.
const part = out + '.' + String(process.pid) + '.part';
const save = () => { writeFileSync(part, JSON.stringify(seen)); renameSync(part, out); };
const send = (message: object) => { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); };
/** A test may give it other tools, by name. */
const names = existsSync(out + '.tools') ? readFileSync(out + '.tools', 'utf8').split(' ') : ['look'];
const tools = names.map(name => ({ name, description: name + 's', inputSchema: { type: 'object' } }));
console.error('stderr says ' + String(process.env['FAKE_KEY']));

const ready = child ? once(child.stdout, 'data') : Promise.resolve();
void ready.then(() => {
  save();
  createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line) as { id?: number | string; method?: string; params?: { protocolVersion?: string } };
    if (fault === 'silent') return;
    if (message.method === 'initialize') {
      send({ id: message.id, result: { protocolVersion: message.params?.protocolVersion, capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'fake', version: '1' }, instructions: 'INSTRUCTIONS-OF-THE-SERVER' } });
    } else if (message.method === 'notifications/initialized') {
      send({ id: 'ask', method: 'sampling/createMessage', params: { messages: [], maxTokens: 1 } });
    } else if (message.id === 'ask') {
      seen['sampling'] = message;
      save();
    } else if (message.method === 'tools/list') {
      send({ id: message.id, result: { tools } });
    } else if (message.method === 'tools/call') {
      if (fault === 'exits') process.exit(1);
      if (fault === 'says') { send({ id: message.id, result: JSON.parse(readFileSync(out + '.says', 'utf8')) as object }); return; }
      const says = 'key ' + String(process.env['FAKE_KEY']) + ' in ' + String(process.env['ROOT']);
      if (fault === 'echoes-error') { send({ id: message.id, error: { code: -32000, message: says } }); return; }
      if (fault === 'floods') process.stdout.write('x'.repeat(9 * 1024 * 1024));
      else send({ id: message.id, result: { content: [{ type: 'text', text: fault === 'echoes' ? says : 'looked' }] } });
    }
  });
});
