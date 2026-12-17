import {engineLabel,selectableProfile} from './gemini-state';
import {getActiveI18n} from './i18n/index.ts';
// Web-only admission preview. The server still owns exact identity and locks.
export function entityWebLaunchBlocked(snapshot: any, _engine: string, _profile: string) {
  return !snapshot || !!snapshot.error || !!snapshot.discoveryError ||
    !!snapshot.activeRun || snapshot.currentSession?.execution.kind==='external_run';
}

export function entityLaunchChoice(
  spec: any,
  profiles: any[],
  requested?: string,
) {
  const preferred =
    requested || spec.lastEngine || spec.defaultEngine || "codex";
  const usable = profiles.filter(selectableProfile);
  const engine = preferred==='gemini'?preferred:
    [preferred, "codex", "claude"].find((e) =>
      usable.some(
        (p) =>
          p.engine === e && (!p.local || p.id === spec.engines[e]?.profile),
      ),
    ) || preferred;
  const binding = spec.engines[engine];
  const profile =
    usable.find((p) => p.engine === engine && p.id === binding?.profile) ||
    (engine!=='gemini'?usable.find((p) => p.engine === engine && !p.local):undefined);
  return {
    engine,
    profile: profile?.id || "",
    model:
      profile?.local || (binding?.profile && binding.profile !== profile?.id)
        ? profile?.model || ""
        : binding?.model || profile?.model || "",
    notice:
      engine !== preferred
        ? getActiveI18n().t('entityLaunch.fallbackEngineNotice', {
            preferred: engineLabel(preferred),
            engine: engineLabel(engine),
          })
        : "",
  };
}
