/** Actions reserved for the two people in a direct message and the approved legal export. */
export const dmPrivateAuditActions: readonly string[] = ['dm_file.downloaded'];

export function isDmPrivateAudit(record: { action: string; metadata?: Readonly<Record<string, unknown>> | null }): boolean {
  return dmPrivateAuditActions.includes(record.action)
    || (record.action === 'access.denied' && record.metadata?.['kind'] === 'dm_file');
}
