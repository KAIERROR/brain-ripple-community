// The model's side for the tests that run the real Claude Code: it asks for one command and then says that the work is
// done. On this computer only, with no account.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

interface BashCall { command: string; run_in_background: boolean }
interface Asked { model?: string; stream?: boolean; messages?: unknown[]; tools?: { name?: string }[] }

export interface FakeApi {
  url: string;
  /** What the command gave back, as Claude Code told it. */
  results: string[];
  /** The answer after the command is held until this is called. */
  finish: () => void;
  /** Another command: the next question with that tool gets it, also in a conversation that has the first one. */
  next: (command: BashCall) => void;
  /** For each command that was asked for: whether the conversation had the result of an earlier one. */
  continued: boolean[];
  close: () => Promise<void>;
}

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

/** `command`: the Bash call that the first question with that tool gets. */
export async function startFakeApi(command: BashCall): Promise<FakeApi> {
  const results: string[] = [];
  const continued: boolean[] = [];
  let call = { id: 'toolu_made_up_1', input: command };
  let calls = 1;
  let answers = 0;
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
      const { id, input } = call;
      const answered = messages.includes(`"tool_use_id":"${id}"`);
      const asks = hasBash && !answered;
      if (asks) continued.push(messages.includes('"tool_result"'));
      if (hasBash && answered) {
        results.push(messages.slice(messages.lastIndexOf('"tool_result"'), messages.lastIndexOf('"tool_result"') + 600));
        await finished;
      }
      const message = { id: `msg_made_up_${String(answers += 1)}`, type: 'message', role: 'assistant', model: asked.model ?? '', stop_sequence: null };
      const usage = { input_tokens: 1, output_tokens: 1 };
      const stop = asks ? 'tool_use' : 'end_turn';
      const block = asks ? { type: 'tool_use', id, name: 'Bash', input } : { type: 'text', text: 'done' };
      if (asked.stream !== true) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content: [block], stop_reason: stop, usage }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end([
        event('message_start', { message: { ...message, content: [], stop_reason: null, usage } }),
        event('content_block_start', { index: 0, content_block: asks ? { ...block, input: {} } : { type: 'text', text: '' } }),
        event('content_block_delta', { index: 0, delta: asks
          ? { type: 'input_json_delta', partial_json: JSON.stringify(input) } : { type: 'text_delta', text: 'done' } }),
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
    continued,
    finish: () => { finish(); },
    next: (input) => { call = { id: `toolu_made_up_${String(calls += 1)}`, input }; },
    close: () => {
      finish();
      server.closeAllConnections();
      return new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    },
  };
}
