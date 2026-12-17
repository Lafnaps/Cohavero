import React from "react";
import {getActiveI18n, useI18n} from "./i18n/index.ts";
import type {CoreMessageKey} from "./i18n/index.ts";

const roleKeys: Record<string, CoreMessageKey> = {
  compact_review: "helper.roleCompactReview",
  usability_review: "helper.roleUsabilityReview",
  history_review: "helper.roleHistoryReview",
  network_recovery_review: "helper.roleNetworkRecovery",
};
export function participant(info: any, fallback: string, parent: string) {
  if (info?.kind !== "child" && info?.authorKind !== "child") return fallback;
  const {t} = getActiveI18n();
  const path = info?.author || info?.authorPath || "";
  const key = path.split("/").at(-1);
  const roleKey = key ? roleKeys[key] : undefined;
  return roleKey
    ? t("helper.roleOfParent", {role: t(roleKey), parent})
    : t("helper.ofParent", {parent});
}
export function HelperContent({ text, children }: any) {
  const {t} = useI18n();
  return (
    <details className="helper-message">
      <summary>
        <span className="helper-preview">{String(text ?? "")
          .replace(/[#*`]/g, "")
          .split("\n")
          .find((s) => s.trim())
          ?.slice(0, 180) || t("helper.reportFallback")}</span>
        <span className="helper-open-label">{t("helper.collapse")}</span>
      </summary>
      {children}
    </details>
  );
}
