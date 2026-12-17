import type {Message} from '../src/types';
import {engineLabel} from './gemini-state';
import {useI18n} from './i18n/index.ts';

export function EngineSwitchDivider({value}: {value: NonNullable<Message['engineSwitch']>}) {
  const {t} = useI18n();
  const describe = (side: typeof value.from) => [engineLabel(side.engine), side.model || side.profile].filter(Boolean).join(' · ');
  return <div className="engine-switch-divider"><span>{t('divider.engineSwitch')}</span> <bdi dir="ltr">{describe(value.from)}</bdi> → <bdi dir="ltr">{describe(value.to)}</bdi></div>;
}

export function SessionRotationDivider({value}: {value: NonNullable<Message['sessionRotation']>}) {
  const {t, fmt} = useI18n();
  const shortId = value.oldNativeId ? value.oldNativeId.slice(0, 8) : '';
  const freed =
    value.fileRemoved && typeof value.sourceBytes === 'number' && value.sourceBytes > 0
      ? ` · ${t('divider.freedNote', {size: fmt.bytes(value.sourceBytes)})}`
      : '';
  return (
    <div className="engine-switch-divider session-rotation-divider">
      <span>{t('divider.newSession')}</span> <bdi dir="ltr">{engineLabel(value.engine)} · {value.profile}</bdi>
      {shortId ? ` (${t('divider.archiveNote', {id: shortId})}${freed})` : ''}
    </div>
  );
}
