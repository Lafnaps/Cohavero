import {getActiveI18n, type I18nContextValue} from './i18n/index.ts';

export function archiveSourceSummary(session:any, t: I18nContextValue['t'] = getActiveI18n().t):string {
  const provenance=session?.provenance,complete=session?.completeness;
  if(!provenance||!complete)return '';
  const source=[['native-public-text-and-supported-inline-images','saved-claude-text-projection'].includes(complete.scope)?'Claude':t('archive.sourceFallback'),provenance.sourceHost].filter(Boolean).join(' · ');
  if(complete.scope==='saved-claude-text-projection')return t('archive.claudeTextOnly',{source});
  if(complete.scope==='entire-saved-archive')return t('archive.entireArchive',{source,copy:complete.sourceBytesComplete?t('archive.copyPreserved'):''});
  if(complete.scope!=='native-public-text-and-supported-inline-images')return t('archive.unconfirmed',{source});
  const images=complete.unsupportedImages>0?t('archive.imagesUnsupported'):complete.inlineImages>0?t('archive.imagesAndText'):t('archive.textOnly');
  return t('archive.nativePublic',{source,images,orig:complete.sourceBytesComplete?t('archive.originalPreserved'):''});
}
