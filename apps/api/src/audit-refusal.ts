import { ApiError } from './http.ts';

/** What the database's audit functions (224) say when they refuse the caller: the workspace admin only, or the core tier only. */
const callerRefusals: readonly string[] = ['workspace admin only', 'core tier only'];

/** Such a refusal becomes FORBIDDEN with the default message; any other error, even another 42501, goes up unchanged. */
export function auditRefusal(error: unknown): never {
  if (error instanceof Error && 'code' in error && error.code === '42501' && callerRefusals.includes(error.message)) {
    throw new ApiError('FORBIDDEN');
  }
  throw error;
}

