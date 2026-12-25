import { sql } from 'kysely';

import type { DataLevel } from '@brain-ripple/contracts/policy';

import { withoutExcludedDocs } from './ai-exclude.ts';
import type { DbSession } from './db.ts';
import type { DbTransaction } from './db.ts';
import type { Authz, TenantPermission } from './authz.ts';
import { inAudience } from './kb-answer.ts';
import type { KbAudience } from './kb-answer.ts';
import type { DeliveredDoc } from './kb-delivery-audit.ts';
import type { KbRow } from './kb.ts';

export interface SourceRef { id: string; kind: string; uri: string; title: string }
/** `docs`: the knowledge documents the text is from, each with its own level. */
export interface Extracted { title: string; text: string; docs?: DeliveredDoc[] }

export interface Extractor {
  readonly kind: string;
  /**
   * Content for the asker, or null when nothing readable. Must apply the asker's permissions, and the audience
   * when the result is also read by others.
   */
  extract(tx: DbTransaction, session: DbSession, source: SourceRef, audience?: KbAudience | null): Promise<Extracted | null>;
}

export class ExtractorRegistry {
  private readonly byKind = new Map<string, Extractor>();

  constructor(fallback?: Extractor) {
    if (fallback) this.byKind.set('*', fallback);
  }

  register(extractor: Extractor) {
    this.byKind.set(extractor.kind, extractor);
  }

  get(kind: string): Extractor | undefined {
    return this.byKind.get(kind);
  }

  /** Extracts with the kind's extractor, or the fallback ('*'), or null when nothing is registered. */
  extract(tx: DbTransaction, session: DbSession, source: SourceRef, audience?: KbAudience | null): Promise<Extracted | null> {
    return (this.byKind.get(source.kind) ?? this.byKind.get('*'))?.extract(tx, session, source, audience) ?? Promise.resolve(null);
  }
}

/** Sources without content access: title plus kind and URI, exactly the pre-extractor behaviour. */
export function urlExtractor(): Extractor {
  return {
    kind: '*',
    extract(_tx, _session, source) {
      return Promise.resolve({ title: source.title, text: source.title + '\n' + source.kind + ' ' + source.uri });
    },
  };
}

export function kbExtractor(authz: Authz, maxDocs = 20): Extractor {
  return {
    kind: 'kb',
    async extract(tx, session, source, audience = null) {
      let readable: string[];
      try {
        readable = await authz.listReadableKbDocs(session.tenantId, session.userId);
      } catch {
        return null; // fail closed: an outage extracts nothing
      }
      const shared = audience?.docs;
      if (shared) readable = readable.filter((id) => shared.has(id));
      readable = await withoutExcludedDocs(tx, session.tenantId, readable);
      if (readable.length === 0) return null;
      // Inside the asker's transaction: the kb_docs RLS policy applies the same rule a second time.
      const rows = (await sql<KbRow>`select id, source_id, path, title, body, data_level, updated_at
        from kb_docs where tenant_id = ${session.tenantId} and source_id = ${source.uri}
        and id = any(${readable}::text[]) and not archived and trashed_at is null
        order by updated_at desc limit ${maxDocs}`.execute(tx)).rows.filter((row) => inAudience(audience, row));
      if (rows.length === 0) return null;
      // Plain text: the orchestrator wraps it as one <data> item and escapes any nested tag-like content.
      const text = rows.map((row) => row.title + '\n' + row.body).join('\n\n');
      return { title: source.title, text, docs: rows.map(({ id, data_level }) => ({ id, data_level })) };
    },
  };
}

/**
 * Offline fixture extractor (dev, tests): documents come from an in-memory vault, each with its data level.
 * Permission is still the asker's: a document whose level is above the asker's read_* tier is left out, and
 * the OpenFGA port is consulted like the real extractors.
 */
export class FixtureExtractor implements Extractor {
  readonly kind = 'fixture';
  private readonly authz: Authz;
  private readonly docs = new Map<string, { title: string; text: string; level: DataLevel }>();

  constructor(authz: Authz) {
    this.authz = authz;
  }

  add(sourceId: string, doc: { title: string; text: string; level: DataLevel }) {
    this.docs.set(sourceId, doc);
  }

  async extract(_tx: DbTransaction, session: DbSession, source: SourceRef): Promise<Extracted | null> {
    const doc = this.docs.get(source.uri);
    if (!doc) return null;
    let allowed: boolean;
    try {
      allowed = await this.authz.checkTenant(session.tenantId, session.userId, ('read_' + doc.level) as TenantPermission);
    } catch {
      return null; // fail closed
    }
    if (!allowed) return null;
    return { title: doc.title, text: doc.title + '\n' + doc.text };
  }
}

