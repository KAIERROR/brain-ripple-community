import { setTimeout as sleep } from 'node:timers/promises';

const hourMs = 3_600_000;

/**
 * Agent usage is counted in whole-hour windows (UTC; the Asia/Taipei day also turns on a whole hour). A test that sends
 * and then reads one window waits out the turn when it is closer than `marginMs`, so it never spans two windows.
 */
export async function clearOfTheHour(marginMs = 30_000) {
  const left = hourMs - (Date.now() % hourMs);
  if (left < marginMs) await sleep(left + 2_000);
}
