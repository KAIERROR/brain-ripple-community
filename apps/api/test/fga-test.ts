import { after } from 'node:test';
import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { AuthzSync } from '../src/authz-sync.ts';
import type { AuthzObject } from '../src/authz-sync.ts';
import type { Database, DbTransaction } from '../src/db.ts';

const storeNamespace = process.env.OPENFGA_TEST_STORE_NAMESPACE;
export const fgaTestOptions = { apiToken: process.env.OPENFGA_TEST_TOKEN, ...(storeNamespace ? { storeNamespace } : {}) };

export interface RetryOff { off: string }
type SyncArgs = ConstructorParameters<typeof AuthzSync>;

const retrying = new Set<TestAuthzSync>();
after(() => Promise.all([...retrying].map((sync) => sync.stopRetry())));
type SyncOptions = NonNullable<SyncArgs[3]>;

export class TestAuthzSync extends AuthzSync {
  private readonly retryTenants = new Set<string>();
  private readonly retryTimer: NodeJS.Timeout | undefined;
  private retryRunning: Promise<unknown> | undefined;
  private retryStopped = false;
  private retryPauseCount = 0;
  /** Skips a round while this answers false (a fault the test injected on purpose is still on). */
  private readonly retryWhen: () => boolean;

  constructor(db: SyncArgs[0], authz: SyncArgs[1], log?: SyncArgs[2],
    options: SyncOptions & { retry?: RetryOff; retryMs?: number; retryWhen?: () => boolean } = {}) {
    super(db, authz, log, options);
    const { retry, retryMs = 250 } = options;
    this.retryWhen = options.retryWhen ?? (() => true);
    if (retry) {
      if (retry.off.trim().length < 10) throw new Error('TestAuthzSync: say why the retry is off (at least 10 characters)');
      return;
    }
    this.retryTimer = setInterval(() => {
      if (this.retryPauseCount > 0) return;
      // One retry at a time: a slow one (up to the timeout per object) is not queued behind.
      this.retryRunning ??= this.retryAll().finally(() => { this.retryRunning = undefined; });
    }, retryMs);
    this.retryTimer.unref();
    retrying.add(this);
  }

  /** Whether pending objects are retried in the background (false with retry off, or after stopRetry). */
  get retrying() {
    return this.retryTimer !== undefined && !this.retryStopped;
  }

  /** Runs a fixture operation between background retries, draining any round already under way. */
  async withRetryPaused<T>(work: () => Promise<T>): Promise<T> {
    this.retryPauseCount++;
    try {
      await this.retryRunning;
      return await work();
    } finally {
      this.retryPauseCount--;
    }
  }

  /** Stops the retry; waits up to 3 s for one under way (a call that never answers is not waited for). */
  async stopRetry() {
    this.retryStopped = true;
    retrying.delete(this);
    clearInterval(this.retryTimer);
    if (this.retryRunning) await Promise.race([this.retryRunning, new Promise((resolve) => setTimeout(resolve, 3000).unref())]);
  }

  private async retryAll() {
    if (!this.retryWhen()) return;
    for (const tenantId of this.retryTenants) if (!this.retryStopped) await this.reconcile(tenantId).catch(() => undefined);
  }

  override markPending(tx: DbTransaction, tenantId: string, objects: readonly AuthzObject[]) {
    this.retryTenants.add(tenantId);
    return super.markPending(tx, tenantId, objects);
  }

  override markPendingCommitted(tenantId: string, object: AuthzObject) {
    this.retryTenants.add(tenantId);
    return super.markPendingCommitted(tenantId, object);
  }

  override markAllPending(tx: DbTransaction, tenantId: string, objects: readonly AuthzObject[]) {
    this.retryTenants.add(tenantId);
    return super.markAllPending(tx, tenantId, objects);
  }

  override flush(tenantId: string, objects: readonly AuthzObject[], limitMs?: number) {
    this.retryTenants.add(tenantId);
    return super.flush(tenantId, objects, limitMs);
  }
}

export async function settled(admin: Kysely<Database>, tenantId: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const pending = (await sql<{ object_type: string; object_id: string }>`select object_type, object_id from authz_sync
      where tenant_id = ${tenantId} and synced_version < version`.execute(admin)).rows;
    if (pending.length === 0) return;
    if (Date.now() > deadline) {
      throw new Error('permission changes still pending after ' + String(timeoutMs) + ' ms: ' + JSON.stringify(pending));
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
