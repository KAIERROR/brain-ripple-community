// the scheduler (pg-boss 12, MIT) inside apps/api. Queues, cron schedules and retries live in the pgboss
// schema of the same Postgres (migration 031), owned by the app role; no other service, no cloud.
// - Job data carries ids only (tenant, schedule, agent), never prompts, results or keys.
// - Logs carry queue names and error codes only.
// - The schedule API registers its queues through work()/schedule() here.
// - Where work runs is not decided here: a schedule's run is a task whose asker is the schedule owner, so only the
//   owner's own Bridge can pick it up.
import { PgBoss } from 'pg-boss';
import type { Job, JobInsert, Queue, SendOptions } from 'pg-boss';

type Log = (message: string) => void;

export const schedulerSchema = 'pgboss';

export interface SchedulerOptions {
  connectionString: string;
  log?: Log;
  /** Seconds between cron evaluations; pg-boss default 30. Tests use a small value. */
  cronWorkerIntervalSeconds?: number;
  pollingIntervalSeconds?: number;
}

const codeOf = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error ? String(error.code) : 'unknown';

export class Scheduler {
  readonly boss: PgBoss;
  private readonly log: Log;
  private readonly pollingIntervalSeconds: number;
  private started = false;

  constructor(options: SchedulerOptions) {
    this.log = options.log ?? ((message) => { console.warn(message); });
    this.pollingIntervalSeconds = options.pollingIntervalSeconds ?? 2;
    this.boss = new PgBoss({
      connectionString: options.connectionString,
      schema: schedulerSchema,
      application_name: 'brain-ripple-scheduler',
      // Migration 031 creates the schema (the app role has no CREATE on the database); pg-boss installs its tables.
      createSchema: false,
      migrate: true,
      max: 4,
      ...(options.cronWorkerIntervalSeconds ? { cronWorkerIntervalSeconds: options.cronWorkerIntervalSeconds } : {}),
    });
    // pg-boss messages can include SQL and job data; log the code only.
    this.boss.on('error', (error) => { this.log('[scheduler] error (' + codeOf(error) + ')'); });
  }

  async start() {
    await this.boss.start();
    this.started = true;
    return this;
  }

  get running() { return this.started; }

  async stop() {
    if (!this.started) return;
    this.started = false;
    await this.boss.stop({ graceful: true, timeout: 10_000 });
  }

  async work<T extends object>(queue: string, handler: (job: Job<T>) => Promise<unknown>,
    options: { queue?: Omit<Queue, 'name'>; burstWhenReadyExceeds?: number } = {}) {
    await this.boss.createQueue(queue, options.queue ?? {});
    return this.boss.work<T>(queue, {
      batchSize: 1, pollingIntervalSeconds: this.pollingIntervalSeconds,
      ...(options.burstWhenReadyExceeds ? { burstWhenReadyExceeds: options.burstWhenReadyExceeds } : {}),
    },
      async ([job]) => {
        try {
          return await handler(job);
        } catch (error) {
          this.log('[scheduler] ' + queue + ' job failed (' + codeOf(error) + ')');
          throw error;
        }
      });
  }

  async send(queue: string, data: object, options: SendOptions = {}) {
    await this.boss.createQueue(queue);
    return this.boss.send(queue, data, options);
  }

  /** Many jobs in one statement. On a stately queue a job whose singletonKey is already queued is dropped. */
  async insert(queue: string, jobs: JobInsert[]) {
    await this.boss.createQueue(queue);
    return this.boss.insert(queue, jobs);
  }

  /** Cron or RFC 5545 rule; key = the schedule id so each schedule has one entry per queue.
   *  `missed: 'once'`: of the times that passed while no scheduler ran, the latest one is sent after the next start.
   *  Without it they are skipped. */
  async schedule(queue: string, cron: string, data: object, key: string, tz = 'Asia/Taipei',
    options: { missed?: 'once' } = {}) {
    await this.boss.createQueue(queue);
    await this.boss.schedule(queue, cron, data, { key, tz, ...options });
  }

  async unschedule(queue: string, key: string) {
    await this.boss.unschedule(queue, key);
  }
}

