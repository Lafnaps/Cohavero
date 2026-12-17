import React from "react";
import {useI18n} from "./i18n/index.ts";
export function SearchMessageSource({item}:{item:any}) {
  const {t} = useI18n();
  if(!item?.canonicalRef && !item?.canonicalObservation && !item?.legacyProjection)return null;
  return <small className="muted">{item.canonicalRef||item.canonicalObservation?t('search.sourceCanonical'):t('search.sourceLegacy')}{[item.engine,item.profile].filter(Boolean).length?' · '+[item.engine,item.profile].filter(Boolean).join(' · '):''}</small>;
}
