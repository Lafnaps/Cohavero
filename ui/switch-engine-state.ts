import type {SwitchEngineRequest, SwitchEngineResult} from '../src/switch-engine';
import {getActiveI18n} from './i18n/index.ts';

export type SwitchIntent = Omit<SwitchEngineRequest, 'operationId'>;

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
