import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';

import { auditProblem, clearsRecords } from './audit-api.ts';
import type { AuditPageOfRecords, AuditRecordsApi, AuditSearch } from './audit-api.ts';

export interface AuditList {
  pages: readonly AuditPageOfRecords[];
  /** The first page is on its way. */
  loading: boolean;
  /** Older records are on their way. */
  loadingMore: boolean;
  /** What went wrong with the last read, unless another one is on its way. */
  problem: string | undefined;
  /** There may be older records to ask for. */
  more: boolean;
  /** The server stopped before the end of the time range. */
  stopped: boolean;
  loadMore: () => void;
  /** Reads the list again from the newest record. Until it answers, nothing old shows. */
  restart: () => void;
}

/**
 * The records of one search, a page at a time. Nothing is kept after the search changes or the page closes: a read still
 * under way is then given up.
 */
export function useAuditRecords(api: AuditRecordsApi, search: AuditSearch): AuditList {
  const client = useQueryClient();
  const queryKey = ['audit-records', search];
  const { data, error, isPending, isFetching, isFetchingNextPage, hasNextPage, fetchNextPage } = useInfiniteQuery({
    queryKey,
    // Without `signal` a read that nobody waits for any more would go on, and keep the old pages until it ends.
    queryFn: async ({ pageParam, signal }) => {
      const page = await api.list({ ...search, ...(pageParam !== undefined && { cursor: pageParam }) }, signal);
      if (page.next_cursor !== null && page.next_cursor === pageParam) throw new Error('The cursor did not advance');
      return page;
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: page => page.next_cursor ?? undefined,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  // A refusal also takes the pages that were listed before it off the list.
  const pages = data && !(error && clearsRecords(error)) ? data.pages : [];
  return {
    pages,
    loading: isPending && isFetching,
    loadingMore: isFetchingNextPage,
    problem: error && !isFetching ? auditProblem(error) : undefined,
    more: pages.length > 0 && hasNextPage,
    stopped: pages.at(-1)?.scan_stopped ?? false,
    loadMore: () => { if (!isFetching) void fetchNextPage(); },
    restart: () => { void client.resetQueries({ queryKey, exact: true }); },
  };
}

