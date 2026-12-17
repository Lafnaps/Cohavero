import React from 'react';
import {speedLabel} from './effective-settings';
import {useI18n} from './i18n/index.ts';
import type {MessageModelSignature as Sig} from '../src/types';

export function MessageModelSignature({signature}: {signature?: Sig | null}) {
  const {t} = useI18n();
  if (!signature) return null;
  const sent = signature.sentModel || signature.requestedModel;
  const observed = signature.observedModel;
  if (!sent && !observed) return null;

  const rerouted = !!(observed && sent && observed !== sent);
  const modelText = rerouted ? `${sent} → ${observed}` : (observed || sent)!;
  const parts = [modelText];
  if (signature.effort) parts.push(signature.effort);
  if (signature.serviceTier && !['default', 'inherit', 'standard'].includes(signature.serviceTier)) {
    parts.push(speedLabel(signature.serviceTier));
  }

  const tooltipLines = [
    t('sig.requested', {value: signature.requestedModel || t('sig.default')}),
    t('sig.sent', {value: sent || t('sig.default')}),
    t('sig.observed', {value: observed || t('sig.unreported')}),
  ];
  if (signature.effort) tooltipLines.push(t('sig.effort', {value: signature.effort}));
  if (signature.serviceTier) tooltipLines.push(t('sig.speed', {value: speedLabel(signature.serviceTier)}));

  return (
    <span
      className={'message-model-sig bidi-ltr' + (rerouted ? ' rerouted' : '')}
      title={tooltipLines.join('\n')}
    >
      {parts.join(' · ')}
    </span>
  );
}
