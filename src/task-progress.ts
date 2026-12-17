import {createHash} from 'node:crypto';
import type {Work} from './workspace-mail.ts';
import type {TaskLimits} from './task-limits.ts';

export interface TaskProgressEvidence {
  publishedIds?: readonly string[];
  children?: ReadonlyArray<{id: string; status: string; messageId?: string}>;
}

const MIN_SCHEDULED_DELAY_SECONDS = 30;

function canonicalPlan(plan: Work['plan']): Array<[string, string]> {
  if (!Array.isArray(plan)) return [];
  return plan.map((item) => [String(item.step || '').trim(), String(item.status || '')]);
}

function canonicalChecks(checks: Work['checks']): Array<[string, string]> {
  if (!Array.isArray(checks)) return [];
  return checks.map((item) => [String(item.text || '').trim(), String(item.status || '')]);
}

function canonicalPublications(w: Work, evidence?: TaskProgressEvidence): string[] {
  const ids = new Set<string>();
  for (const id of w.report?.attachments || []) {
    if (typeof id === 'string' && id) ids.add(id);
  }
  for (const id of evidence?.publishedIds || []) {
    if (typeof id === 'string' && id) ids.add(id);
  }
  return [...ids].sort();
}

function canonicalChildren(evidence?: TaskProgressEvidence): Array<[string, string, string]> {
  if (!Array.isArray(evidence?.children)) return [];
  return evidence.children
    .map((c) => [String(c.id || ''), String(c.status || ''), String(c.messageId || '')] as [string, string, string])
    .sort((a, b) => a[0].localeCompare(b[0]));
}

/**
 * Only a distinct finished execution changes the guard.
 *
 * Threshold contract (109-P1-05 / 109-P2-01):
 * - `repeated` / `structuralRepeated` count consecutive repeats AFTER the initial observation
 *   (`0` on 1st observation, `1` on 2nd, `2` on 3rd, `3` on 4th -> blocked when `>= maxNoProgress`, default `3`).
 * - Delayed scheduled polling (`resumeAfterSeconds >= 30`) is bounded by `maxScheduledChecks` and
 *   task deadline, so repeating a wait observation does not falsely trip the guard, and does NOT
 *   reset an immediate no-progress streak either.
 */
export function recordTaskProgress(
  w: Work,
  execution: string,
  status: string,
  limits: TaskLimits,
  evidence?: TaskProgressEvidence,
): string {
  const g = (w.progressGuard ||= {execution: '', signature: '', repeated: 0, failures: 0});
  const receipt = execution + ':' + status;
  if (g.execution === receipt) return g.blocked || '';
  g.execution = receipt;
  g.blocked = '';
  if (status !== 'completed') {
    g.failures++;
    if (limits.maxFailures && g.failures >= limits.maxFailures) {
      g.blocked = `Consecutive failed turns: ${g.failures}; limit ${limits.maxFailures}. Check the result before continuing.`;
    }
    return g.blocked;
  }

  g.failures = 0;
  if (w.report?.status === 'continue') {
    const isDelayedCheck =
      typeof w.report.resumeAfterSeconds === 'number' &&
      w.report.resumeAfterSeconds >= MIN_SCHEDULED_DELAY_SECONDS;
    if (isDelayedCheck) {
      // Scheduled status checks legitimately repeat until job completes or budget/deadline expires;
      // preserve prior immediate repeat counters without resetting them so alternating delays cannot evade guard.
      return g.blocked;
    }

    const publications = canonicalPublications(w, evidence);
    const children = canonicalChildren(evidence);
    const cursor = typeof w.report.progressCursor === 'string' ? w.report.progressCursor.trim() : '';

    const verbatimSig = createHash('sha256')
      .update(
        JSON.stringify([
          w.report.summary.trim(),
          w.report.nextStep.trim(),
          publications,
          cursor,
          canonicalPlan(w.plan),
          canonicalChecks(w.checks),
          children,
        ]),
      )
      .digest('hex');
    g.repeated = verbatimSig === g.signature ? g.repeated + 1 : 0;
    g.signature = verbatimSig;

    // 109-P2-01: Structural progress signature applies to owner tasks (`origin === 'chat'`),
    // checking durable facts (plan, checks, confirmed publications, child statuses, progressCursor)
    // while ignoring paraphrased summary/nextStep wording. Incoming colleague `report_work` lacks
    // plan/checks/progressCursor and keeps its own verbatim repeat guard + 5/5 cap.
    let structuralBlocked = false;
    if (w.origin === 'chat') {
      const structuralSig = createHash('sha256')
        .update(
          JSON.stringify([
            canonicalPlan(w.plan),
            canonicalChecks(w.checks),
            publications,
            children,
            cursor,
          ]),
        )
        .digest('hex');
      const prevStructRep = typeof g.structuralRepeated === 'number' ? g.structuralRepeated : 0;
      g.structuralRepeated = structuralSig === g.structuralSignature ? prevStructRep + 1 : 0;
      g.structuralSignature = structuralSig;
      structuralBlocked = !!(limits.maxNoProgress && g.structuralRepeated >= limits.maxNoProgress);
    }

    if (limits.maxNoProgress && g.repeated >= limits.maxNoProgress) {
      g.blocked = `Continuation repeated without a new report ${g.repeated} times; limit ${limits.maxNoProgress}. Progress check required.`;
    } else if (structuralBlocked) {
      g.blocked = `Immediate continuation repeated ${g.structuralRepeated} times without measurable progress (plan, checks, publications, child tasks, and progressCursor did not change); limit ${limits.maxNoProgress}. Progress check required.`;
    }
  } else {
    g.repeated = 0;
    g.signature = '';
    g.structuralRepeated = 0;
    g.structuralSignature = '';
  }
  return g.blocked;
}
