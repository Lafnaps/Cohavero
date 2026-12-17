export const defaultTaskLimits = {
  maxDepth: 8,
  maxOpenTasks: 32,
  maxCreatedPerMinute: 32,
  maxNoProgress: 3,
  maxFailures: 4,
  maxDispatches: 0,
  maxStages: 200,
};
export type TaskLimits = typeof defaultTaskLimits;
export const taskLimitLabels: Record<keyof TaskLimits,string> = {
  maxDepth:'Delegation depth', maxOpenTasks:'Concurrent open tasks',
  maxCreatedPerMinute:'New tasks and notes per minute', maxNoProgress:'Repeated continuations without a new report',
  maxFailures:'Consecutive failed turns', maxDispatches:'Total dispatches across the chain', maxStages:'Task stages',
};
export function taskLimits(saved?: Partial<TaskLimits>): TaskLimits {
  return {...defaultTaskLimits,...saved};
}
export function validateTaskLimits(value: unknown): TaskLimits {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw Error('Task limits object is required');
  for (const [key,n] of Object.entries(value))
    if (!Object.hasOwn(defaultTaskLimits,key) || !Number.isSafeInteger(n) || n<0)
      throw Error('Task limits must be non-negative integers; 0 means unlimited');
  return taskLimits(value);
}
export function validateReportText(data: any, summaryLimit=64000) {
  if (typeof data.summary!=='string' || !data.summary.trim() || data.summary.length>summaryLimit)
    throw Error(`Summary must be 1 to ${summaryLimit} characters. Attach the full report as a file.`);
  if (data.nextStep!==undefined && (typeof data.nextStep!=='string' || data.nextStep.length>4000))
    throw Error('nextStep must be at most 4000 characters. Attach the full continuation as a file and pass a short cursor.');
}
