// Types for what TypeScript imports from disk-clean.mjs: the threshold, one source for hq's disk-watch.ts (task 2741).
export const PRESSED_AT: number;
/** cleanTaskTmp: the /tmp/t<N> of a task that closed, removed when nothing holds it (task 3209). */
export interface TaskTmpResult { path: string; removed: boolean; freed: number; missing?: boolean; held?: string; error?: string }
export function cleanTaskTmp(task: number, opts?: { tmp?: string; uid?: number; rootUid?: number; dockerBin?: string; sudoBin?: string; proc?: string | null }): Promise<TaskTmpResult>;
