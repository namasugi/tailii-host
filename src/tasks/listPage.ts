/** 一覧の終わったタスク（完了・確認済み・失敗・中止）を新しい順に区切って返す。 */

/** 目印も件数も無い要求（古いアプリ・CLI）は全件。件数だけ省いた続きの要求はこの件数。 */
export const TASK_LIST_ENDED_DEFAULT = 50;
/** `endedLimit` で 1 回に返す終わったタスクの上限。 */
export const TASK_LIST_ENDED_MAX = 500;
/**
 * `endedSince` の取り直しで返す上限と既定。読み込み済みの範囲をまとめて返すので大きめにする（奥まで読んでいる行を消さない）。
 * アプリの `TaskQueueModel.endedReloadLimit` と同じ値にする。
 */
export const TASK_LIST_SINCE_MAX = 2000;

const ENDED_STATUSES: ReadonlySet<string> = new Set(["completed", "acknowledged", "failed", "cancelled"]);

/** 目印。`endedBefore` はこの組より古い行、`endedSince` はこの組以上（同じ行を含む新しい側）を頼む。`endedAtMs` は行の `endedAtMs`（無ければ `createdAtMs`）。 */
export interface TaskListCursor {
  endedAtMs: number;
  id: string;
}

export interface TaskListPageRequest {
  endedLimit?: number;
  endedBefore?: TaskListCursor;
  endedSince?: TaskListCursor;
}

interface PagedRow {
  id: string;
  status: string;
  result?: { merge?: { state?: string } };
  endedAtMs?: number;
  createdAtMs: number;
}

export interface TaskListPage<T> {
  tasks: T[];
  /** 絞り込み後の終わったタスクの総数（目印より新しいものも含む）。 */
  endedTotal: number;
  /** 返した最後の行より古い終わったタスクが残っているか。 */
  endedHasMore: boolean;
}

export function isEndedTask(row: Pick<PagedRow, "status" | "result">): boolean {
  return ENDED_STATUSES.has(row.status) && row.result?.merge?.state !== "failed";
}

/** アプリの完了セクションと同じ並び。`endedAtMs ?? createdAtMs` の降順、同値は id の降順（UTF-16 単位）。 */
export function compareEndedNewestFirst(a: PagedRow, b: PagedRow): number {
  const left = a.endedAtMs ?? a.createdAtMs;
  const right = b.endedAtMs ?? b.createdAtMs;
  if (left !== right) return right - left;
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}

function olderThan(row: PagedRow, cursor: TaskListCursor): boolean {
  const key = row.endedAtMs ?? row.createdAtMs;
  return key < cursor.endedAtMs || (key === cursor.endedAtMs && row.id < cursor.id);
}

/**
 * `endedLimit`・`endedBefore`・`endedSince` がどれも無ければ、並びを変えずに全件を返す（印を送らない要求との互換）。
 * `endedBefore` があれば、その目印より古い終わったタスクだけを返す（終わっていない行は含めない）。
 * それ以外は、終わっていない行をすべて元の順に、終わった行を新しい順に `endedLimit` 件まで返す。
 * `endedSince` があれば、終わった行はその目印以上（読み込み済みの末尾から先頭まで）に絞る。件数の既定と上限は 2000。
 */
export function pageTaskList<T extends PagedRow>(rows: readonly T[], request: TaskListPageRequest = {},
  needsAttention: (row: T) => boolean = () => false): TaskListPage<T> {
  const isEnded = (row: T) => isEndedTask(row) && !needsAttention(row);
  const ended = rows.filter(isEnded);
  const { endedBefore, endedSince } = request;
  if (request.endedLimit === undefined && endedBefore === undefined && endedSince === undefined) {
    return { tasks: [...rows], endedTotal: ended.length, endedHasMore: false };
  }
  const since = endedBefore === undefined && endedSince !== undefined;
  const max = since ? TASK_LIST_SINCE_MAX : TASK_LIST_ENDED_MAX;
  const limit = Math.min(Math.max(1, request.endedLimit ?? (since ? TASK_LIST_SINCE_MAX : TASK_LIST_ENDED_DEFAULT)), max);
  const candidates = (endedBefore === undefined ? ended : ended.filter((row) => olderThan(row, endedBefore)))
    .sort(compareEndedNewestFirst);
  const inRange = endedBefore === undefined && endedSince !== undefined
    ? candidates.filter((row) => !olderThan(row, endedSince)) : candidates;
  const page = inRange.slice(0, limit);
  return {
    tasks: endedBefore === undefined ? [...rows.filter((row) => !isEnded(row)), ...page] : page,
    endedTotal: ended.length,
    endedHasMore: candidates.length > page.length,
  };
}
