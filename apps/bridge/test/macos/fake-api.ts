// The model's side for the tests that run the real Claude Code: it asks for one command and then says that the work is
// done. On this computer only, with no account.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

interface Asked { model?: string; stream?: boolean; messages?: unknown[]; tools?: { name?: string }[] }

export interface FakeApi {
  url: string;
  /** What the command gave back, as Claude Code told it. */
  results: string[];
  /** The answer after the command is held until this is called. */
  finish: () => void;
  close: () => Promise<void>;
}

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

/** `command`: the Bash call that the first question with that tool gets. */
export async function startFakeApi(command: { command: string; run_in_background: boolean }): Promise<FakeApi> {
  const results: string[] = [];
  let finish = () => { /* set below, before anyone can call it */ };
  const finished = new Promise<void>((resolve) => { finish = resolve; });

  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      if (!request.url?.startsWith('/v1/messages') || request.url.includes('count_tokens')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
        return;
      }
      const asked = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Asked;
      const messages = JSON.stringify(asked.messages ?? []);
      const hasBash = asked.tools?.some((tool) => tool.name === 'Bash') === true;
      const answered = messages.includes('"tool_result"');
      const calls = hasBash && !answered;
      if (hasBash && answered) {
        results.push(messages.slice(messages.indexOf('"tool_result"'), messages.indexOf('"tool_result"') + 600));
        await finished;
      }
      const message = { id: 'msg_made_up', type: 'message', role: 'assistant', model: asked.model ?? '', stop_sequence: null };
      const usage = { input_tokens: 1, output_tokens: 1 };
      const stop = calls ? 'tool_use' : 'end_turn';
      const block = calls ? { type: 'tool_use', id: 'toolu_made_up', name: 'Bash', input: command } : { type: 'text', text: 'done' };
      if (asked.stream !== true) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content: [block], stop_reason: stop, usage }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end([
        event('message_start', { message: { ...message, content: [], stop_reason: null, usage } }),
        event('content_block_start', { index: 0, content_block: calls ? { ...block, input: {} } : { type: 'text', text: '' } }),
        event('content_block_delta', { index: 0, delta: calls
          ? { type: 'input_json_delta', partial_json: JSON.stringify(command) } : { type: 'text_delta', text: 'done' } }),
        event('content_block_stop', { index: 0 }),
        event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }),
        event('message_stop', {}),
      ].join(''));
    })().catch(() => { response.destroy(); });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    results,
    finish: () => { finish(); },
    close: () => {
      finish();
      server.closeAllConnections();
      return new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    },
  };
}
