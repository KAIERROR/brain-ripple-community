import { graphUnfinishedStatuses, graphViewTypes } from '@brain-ripple/contracts/work-graph';
import type { GraphViewPage, GraphViewRow, GraphViewType } from '@brain-ripple/contracts/work-graph';

export { graphUnfinishedStatuses };
export type GraphType = GraphViewType;
export type GraphRow = GraphViewRow;
export type GraphPage = GraphViewPage;
export const graphTypes: readonly GraphType[] = graphViewTypes;
export const graphTypeNames: Record<GraphType, string> = { work_item: '工作項', wait: '等待', decision: '決定', run_record: '執行紀錄' };

export const graphStatusNames: Record<GraphType, Record<string, string>> = {
  work_item: { open: '待接', in_progress: '進行中', waiting: '等待中', in_review: '待審', done: '完成', cancelled: '取消' },
  wait: { waiting: '等待中', resolved: '已解決', cancelled: '取消' },
  decision: { proposed: '提議中', decided: '已決定', superseded: '已被取代', withdrawn: '已撤回' },
  run_record: { succeeded: '成功', failed: '失敗', cancelled: '取消' },
};

export interface GraphQuery {
  type: GraphType | 'all';
  /** 'all', 'unfinished' (未結束; not the work item status 'open', 待接), or one status of the chosen type. */
  status: string;
  mine: boolean;
  /** The server's opaque cursor: next_after sent back as it is. */
  after?: string | undefined;
  limit: number;
}

/** total counts only rows the reader may see; hidden rows are neither listed nor counted. */
export type GraphApi = (query: GraphQuery) => Promise<GraphPage>;

export const graphPath = '/api/graph';
export function graphSearch(query: GraphQuery) {
  return new URLSearchParams({
    type: query.type, status: query.status, mine: String(query.mine), limit: String(query.limit),
    ...(query.after && { after: query.after }),
  }).toString();
}
