import process from 'node:process';
import { Worker } from 'node:worker_threads';
import type { OfficeJob, OfficeText } from './sandbox.ts';

// Supervise the worker on a separate event loop within its disposable process. RSS includes the
// worker's native allocations, and peak RSS catches bursts that finish between samples.
// This is a sampled stop threshold. A single allocation can cross it before the next sample.
process.once('disconnect', () => { process.exit(0); });
process.once('message', ({ job, memoryMb }: { job: OfficeJob; memoryMb: number }) => {
  const limitKiB = memoryMb * 1024;
  // Linux carries the parent's resident memory into a new child's maxRSS (fork, then exec), so a big API process made
  // every file look too large. Only a peak that grew after this process started is its own; the current size always is.
  const inherited = process.resourceUsage().maxRSS;
  const overBudget = () => {
    const peak = process.resourceUsage().maxRSS;
    return process.memoryUsage.rss() / 1024 > limitKiB || (peak > inherited && peak > limitKiB);
  };
  const send = (answer: OfficeText) => { process.send?.(answer); };
  if (overBudget()) {
    send('too_large');
    return;
  }

  const worker = new Worker(new URL('./parse-worker.ts', import.meta.url), {
    workerData: job,
    resourceLimits: { maxOldGenerationSizeMb: Math.floor(memoryMb / 2), maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  });
  let answered = false;
  const finish = (answer: OfficeText) => {
    if (answered) return;
    answered = true;
    clearInterval(watchdog);
    send(overBudget() ? 'too_large' : answer);
  };
  const watchdog = setInterval(() => {
    if (overBudget()) finish('too_large');
  }, 10);
  worker.once('message', finish);
  worker.once('error', (error: Error & { code?: string }) => {
    finish(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'too_large' : 'invalid');
  });
  worker.once('exit', () => { finish('invalid'); });
});
