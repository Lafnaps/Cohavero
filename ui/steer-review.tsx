import React, {useEffect, useRef, useState} from "react";
import {browserStorage} from "./local-store";
import {useI18n} from "./i18n/index.ts";

// A manual acknowledgement, never a delivery check or another send attempt.
export function SteerReview({conversationId, messageId, status, mark, refresh}: {
  conversationId: string;
  messageId: string;
  status: string;
  mark: () => Promise<unknown>;
  refresh: () => void;
}) {
  const { t } = useI18n();
  const storageKey = "aw-steer-review-" + conversationId + ":" + messageId;
  const [phase, setPhase] = useState<"idle" | "pending" | "reviewed" | "unknown">(
    () => browserStorage.getItem(storageKey) ? "unknown" : "idle");
  const claimed = useRef(false);
  const button = useRef<HTMLButtonElement>(null), result = useRef<HTMLElement>(null);
  const focusResult = useRef(false);
  useEffect(() => {
    // Only a server receipt retires the durable attempt marker.
    if (status === "steer_reviewed") browserStorage.removeItem(storageKey);
  }, [storageKey, status]);
  useEffect(() => {
    if (phase === "reviewed" && focusResult.current) {
      focusResult.current = false;
      if (document.activeElement === document.body) result.current?.focus({preventScroll: true});
    }
  }, [phase]);
  if (!["steer_uncertain", "steer_reviewed"].includes(status)) return null;
  if (status === "steer_reviewed" || phase === "reviewed")
    return <small ref={result} tabIndex={-1} className="delivery" role="status">{t('steer.markedManual')}</small>;

  async function review() {
    // React may not have disabled the button before a second synchronous click.
    if (claimed.current) return;
    if (browserStorage.getItem(storageKey)) {
      setPhase("unknown");
      return;
    }
    claimed.current = true;
    focusResult.current = document.activeElement === button.current;
    // Survive chat changes/reload after a lost ACK; only reconcile this same ID.
    browserStorage.setItem(storageKey, "attempted");
    setPhase("pending");
    try {
      const receipt = await mark() as {reviewed?: boolean} | null;
      if (receipt?.reviewed !== true) throw Error("Missing manual review receipt");
      setPhase("reviewed");
      refresh();
    } catch {
      // The write may have succeeded. Reconcile by GET; do not replay the POST.
      setPhase("unknown");
    }
  }
  return <div className="alert steer-review" role="group" aria-label={t('steer.groupAria')}>
    <div className="steer-review-copy">
      <p>{t('steer.unconfirmedLead')}</p>
      {phase === "unknown"
        ? <p role="alert">{t('steer.saveUnknown')}</p>
        : <small>{t('steer.manualHint')}</small>}
    </div>
    {phase === "unknown"
      ? <button type="button" onClick={refresh}>{t('sessionStatus.refreshStatus')}</button>
      : <button ref={button} type="button" disabled={phase === "pending"} onClick={() => void review()}>
          {phase === "pending" ? t('steer.savingMark') : t('steer.markReviewed')}
        </button>}
  </div>;
}
