import type { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';

// The child's watchdog, with its process and worker replaced: current and peak resident memory
// (both in KiB) are whatever the test says they are.
const fakes = vi.hoisted(() => ({
  maxRSS: 0,
  rss: 0,
  sent: [] as unknown[],
  workers: [] as { emit: (event: string, value: unknown) => boolean }[],
}));

vi.mock('node:process', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  const fake = new Emitter();
  return {
    default: Object.assign(fake, {
      resourceUsage: () => ({ maxRSS: fakes.maxRSS }),
      memoryUsage: { rss: () => fakes.rss * 1024 },
      send: (answer: unknown) => { fakes.sent.push(answer); },
    }),
  };
});

vi.mock('node:worker_threads', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  return {
    Worker: class extends Emitter {
      constructor() {
        super();
        fakes.workers.push(this);
      }
    },
  };
});

const { default: fakeProcess } = await import('node:process') as unknown as { default: EventEmitter };
const start = () => { fakeProcess.emit('message', { job: { kind: 'pdf', data: new Uint8Array(0) }, memoryMb: 192 }); };
const answer = { text: '常見文件內容', cut: false };

// Each test is a new child process: the module answers one message.
beforeEach(async () => {
  fakeProcess.removeAllListeners();
  fakes.sent.length = 0;
  fakes.workers.length = 0;
  fakes.rss = 32 * 1024;
  fakes.maxRSS = 32 * 1024;
  vi.resetModules();
  await import('./parse-child.ts');
});

it('reports excess resident memory while the parser is still working, and reports only once', async () => {
  start();
  expect(fakes.workers).toHaveLength(1);
  expect(fakes.sent).toEqual([]);

  // The worker has not answered; only the watchdog can notice that the process passed its budget.
  fakes.maxRSS = 193 * 1024;
  await vi.waitFor(() => { expect(fakes.sent).toEqual(['too_large']); });
  fakes.workers[0]?.emit('message', answer);
  expect(fakes.sent).toEqual(['too_large']);
});

it('does not count the memory of its parent: an inherited peak over the budget still reads a normal file', async () => {
  // Linux: the parent API used 300 MB, this child uses 40 MB.
  fakes.maxRSS = 300 * 1024;
  fakes.rss = 40 * 1024;
  start();
  expect(fakes.workers).toHaveLength(1);
  await new Promise(resolve => setTimeout(resolve, 40)); // a few watchdog samples
  fakes.workers[0]?.emit('message', answer);
  expect(fakes.sent).toEqual([answer]);
});

it('under an inherited peak, its own current memory still stops it', async () => {
  fakes.maxRSS = 300 * 1024;
  fakes.rss = 40 * 1024;
  start();
  fakes.rss = 193 * 1024;
  await vi.waitFor(() => { expect(fakes.sent).toEqual(['too_large']); });
});
