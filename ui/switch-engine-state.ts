import type {
  SwitchEngineOptionProfile,
  SwitchEngineOptionsView,
  SwitchEngineRequest,
  SwitchEngineResult,
} from '../src/switch-engine';
import type {Engine} from '../src/types';
import {getActiveI18n, type CoreMessageKey} from './i18n/index.ts';

export type SwitchIntent = Omit<SwitchEngineRequest, 'operationId'> & {expectedSavedSessionId?: string};

export type SavedSessionNotice = {key: CoreMessageKey; params?: {id: string}};

export function buildSwitchIntent(
  targetEngine: Engine,
  profile: SwitchEngineOptionProfile,
  targetModel: string,
  targetEffort: string | undefined,
  saved: boolean,
): SwitchIntent {
  const target = {targetEngine, targetProfile: profile.id, targetModel, targetEffort};
  if (!saved || !profile.hasSavedSession) return {...target, preserveSessionMode: 'fresh'};
  if (!profile.savedSessionId) throw Error(getActiveI18n().t('switchEngine.optionsUnconfirmed'));
  return {...target, preserveSessionMode: 'resume_saved', expectedSavedSessionId: profile.savedSessionId};
}

function invalidateSavedSession(
  data: SwitchEngineOptionsView,
  targetEngine: Engine,
  targetProfile: string,
  reason?: SwitchEngineOptionProfile['savedSessionUnavailableReason'],
) {
  let id: string | undefined;
  const options = data.options.map((group) => {
    if (group.engine !== targetEngine) return group;
    const profiles = group.profiles.map((profile): SwitchEngineOptionProfile => {
      if (profile.id !== targetProfile) return profile;
      const missingSavedSessionId = profile.savedSessionId || profile.missingSavedSessionId;
      id = missingSavedSessionId?.slice(0, 8);
      return {
        ...profile,
        hasSavedSession: false,
        savedSessionId: undefined,
        ...(reason && {missingSavedSessionId, savedSessionUnavailableReason: reason}),
      };
    });
    return {...group, profiles};
  });
  return {data: {...data, options}, id};
}

export function applySavedSessionChangedError(
  data: SwitchEngineOptionsView,
  targetEngine: Engine,
  targetProfile: string,
  error: unknown,
): {data: SwitchEngineOptionsView; notice: SavedSessionNotice; requiresReload: true} | null {
  if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'SAVED_SESSION_CHANGED') {
    return null;
  }
  const updated = invalidateSavedSession(data, targetEngine, targetProfile);
  return {
    data: updated.data,
    notice: {key: 'switchEngine.savedSessionChangedOnSubmit'},
    requiresReload: true,
  };
}

export function applySavedSessionUnavailableError(
  data: SwitchEngineOptionsView,
  targetEngine: Engine,
  targetProfile: string,
  error: unknown,
): {data: SwitchEngineOptionsView; notice: SavedSessionNotice; requiresFreshConfirmation: true} | null {
  if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'SAVED_SESSION_UNAVAILABLE') {
    return null;
  }
  const reason = 'reason' in error ? error.reason : undefined;
  const {data: updated, id} = invalidateSavedSession(
    data, targetEngine, targetProfile, reason === 'archived' || reason === 'invalid' || reason === 'ambiguous' ? reason : 'missing',
  );
  return {
    data: updated,
    notice: id
      ? {key: reason === 'archived' ? 'switchEngine.savedSessionArchivedOnSubmit' : 'switchEngine.savedSessionUnavailableOnSubmit', params: {id}}
      : {key: reason === 'archived' ? 'switchEngine.savedSessionArchivedOnSubmitNoId' : 'switchEngine.savedSessionUnavailableOnSubmitNoId'},
    requiresFreshConfirmation: true,
  };
}

export async function submitEngineSwitch(
  chatId: string,
  intent: SwitchIntent,
  post: (url: string, value: unknown) => Promise<SwitchEngineResult>,
  newId: () => string,
): Promise<SwitchEngineResult> {
  const result = await post('/conversations/' + encodeURIComponent(chatId) + '/switch-engine', {
    ...intent,
    operationId: newId(),
  });
  const actualModel = result?.switched?.to?.model;
  const modelConfirmed =
    actualModel === intent.targetModel ||
    (intent.targetEngine === 'gemini' &&
      typeof actualModel === 'string' &&
      actualModel.length > 0 &&
      result?.switched?.to?.requestedModel === intent.targetModel &&
      intent.targetModel.toLowerCase().startsWith(actualModel.toLowerCase() + '-'));
  if (
    result?.ok !== true ||
    result.stage !== 'switched' ||
    result.conversation?.id !== chatId ||
    result.currentSession?.identity?.conversationId !== chatId ||
    result.switched?.to?.engine !== intent.targetEngine ||
    result.switched.to.profile !== intent.targetProfile ||
    !modelConfirmed
  ) {
    throw Error(getActiveI18n().t('switchEngine.unconfirmed'));
  }
  return result;
}
