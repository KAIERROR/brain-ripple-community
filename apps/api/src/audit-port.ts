import type { DbTransaction } from './db.ts';

export interface AuditInput {
  tenantId: string;
  actorId: string | null;
  action: string;
  objectId?: string;
  metadata?: Readonly<Record<string, unknown>>;
}

export interface Audit {
  record(tx: DbTransaction, input: AuditInput): Promise<void>;
}
