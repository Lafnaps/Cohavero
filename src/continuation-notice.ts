export type ProgressGuardPresentation = {
  code:'repetition'|'failed_turns';
  title:string;
  detail:string;
};

// Presentation only. Match the persisted task-progress reasons, not arbitrary
// errors; this helper neither grants admission nor changes the guard state.
export function progressGuardPresentation(reason:unknown):ProgressGuardPresentation|undefined {
  if(typeof reason!=='string')return;
  const text=reason.trim().replace(/^Continuation held:\s*/, '');
  if(/^(?:Dispatch repeated without a new causal fact \d+ times; limit \d+\.|Continuation repeated without a new report \d+ times; limit \d+\. Progress check required\.)$/.test(text))
    return {code:'repetition',title:'Stopped due to repetition',detail:'The system selected the next step multiple times without confirmed new progress. Automatic continuation stopped; tasks are preserved. Inspect the reason for repetition.'};
  if(/^Consecutive failed turns: \d+; limit \d+\. (?:Check the result before continuing\.|Reconciliation required; retry is not allowed\.)$/.test(text))
    return {code:'failed_turns',title:'Stopped after errors',detail:'Several consecutive turns failed. Tasks are preserved. Review the results and fix the cause before starting again.'};
}
