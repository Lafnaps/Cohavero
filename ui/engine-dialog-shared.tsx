import React, {useEffect, useRef} from 'react';
import {isImeComposing, useI18n} from './i18n/index.ts';
import {containModalTab} from './modal-focus';
import {CUSTOM_MODEL_SENTINEL, type ModelPickerEntry, type RawLiveModel} from './model-picker-options';

export function useModalDialogLifecycle(
  ref: React.RefObject<HTMLDialogElement | null>,
  {restoreFocus}: {restoreFocus: 'chat-actions-menu' | 'active-element'},
) {
  useEffect(() => {
    const dialog = ref.current;
    if (restoreFocus === 'chat-actions-menu') {
      const opener = document.querySelector<HTMLElement>('.chat-actions-menu > summary');
      dialog?.showModal();
      return () => {
        dialog?.close();
        if (opener?.isConnected && !document.querySelector('dialog[open]')) opener.focus({preventScroll: true});
      };
    }

    if (!dialog) return;
    const previous = document.activeElement as HTMLElement | null;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      previous?.focus?.();
    };
  }, [ref, restoreFocus]);
}

export function useImeSafeDialogProps({
  onClose,
  canClose,
  trapTab = false,
}: {
  onClose: () => void;
  canClose?: () => boolean;
  trapTab?: boolean;
}) {
  const composingRef = useRef(false);
  return {
    onCompositionStart() { composingRef.current = true; },
    onCompositionEnd() { composingRef.current = false; },
    onKeyDown(event: React.KeyboardEvent<HTMLDialogElement>) {
      if (event.key === 'Escape' && (composingRef.current || isImeComposing(event))) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (trapTab) containModalTab(event);
    },
    onCancel(event: React.SyntheticEvent<HTMLDialogElement>) {
      event.preventDefault();
      if (composingRef.current) return;
      if (!canClose || canClose()) onClose();
    },
  };
}

interface CatalogResponse {
  catalog?: {models?: RawLiveModel[]; source?: string; local?: boolean; warning?: unknown};
  warning?: unknown;
}

export function loadDialogModelCatalog(
  get: (url: string, init?: RequestInit) => Promise<CatalogResponse>,
  url: string,
  onLoad: (entry: {models: RawLiveModel[]; source: string; local: boolean}, warning?: string) => void,
  onFailure?: () => void,
) {
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]);
  get(url, {signal})
    .then((res) => {
      if (abort.signal.aborted) return;
      const catalog = res?.catalog;
      const warning =
        (typeof res?.warning === 'string' && res.warning.trim()) ||
        (typeof catalog?.warning === 'string' && catalog.warning.trim()) ||
        undefined;
      onLoad({
        models: Array.isArray(catalog?.models) ? catalog.models : [],
        source: catalog?.source || 'fallback',
        local: !!catalog?.local,
      }, warning);
    })
    .catch(() => {
      if (!abort.signal.aborted) onFailure?.();
    });
  return () => abort.abort();
}

// These dialogs fall back to the first preset when a model disappears from the catalog.
export function resolveModelSelectValue(model: string, modelOptions: readonly {id: string}[], customMode: boolean) {
  if (customMode) return CUSTOM_MODEL_SENTINEL;
  const clean = model.trim();
  return modelOptions.some((option) => option.id === clean) ? clean : modelOptions[0]?.id || '';
}

interface ModelAndEffortFieldsProps {
  modelOptions: readonly ModelPickerEntry[];
  model: string;
  customMode: boolean;
  availableEfforts: readonly string[];
  effort: string;
  modelAria: string;
  customModelAria: string;
  effortAria: string;
  placeholder?: string;
  setCustomMode: (custom: boolean) => void;
  setModel: (model: string) => void;
  setEffort: (effort: string) => void;
  onModelTouch?: () => void;
  onEffortTouch?: () => void;
}

export function ModelAndEffortFields({
  modelOptions, model, customMode, availableEfforts, effort,
  modelAria, customModelAria, effortAria, placeholder,
  setCustomMode, setModel, setEffort, onModelTouch, onEffortTouch,
}: ModelAndEffortFieldsProps) {
  const {t} = useI18n();
  return (
    <>
      <label>
        {t('newChat.model')}
        <select
          aria-label={modelAria}
          value={resolveModelSelectValue(model, modelOptions, customMode)}
          onChange={(event) => {
            onModelTouch?.();
            const value = event.target.value;
            setCustomMode(value === CUSTOM_MODEL_SENTINEL);
            if (value !== CUSTOM_MODEL_SENTINEL) setModel(value);
          }}
        >
          {modelOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
          <option value={CUSTOM_MODEL_SENTINEL}>{t('newChat.customModelOption')}</option>
        </select>
      </label>
      {customMode && (
        <label>
          {t('newChat.modelIdLabel')}
          <input
            aria-label={customModelAria}
            value={model}
            placeholder={placeholder}
            onChange={(event) => {
              onModelTouch?.();
              setModel(event.target.value);
            }}
            autoComplete="off"
          />
        </label>
      )}
      {!customMode && availableEfforts.length > 0 && (
        <label>
          {t('audit.effortLabel')}
          <select
            aria-label={effortAria}
            value={availableEfforts.includes(effort) ? effort : availableEfforts[0]}
            onChange={(event) => {
              onEffortTouch?.();
              setEffort(event.target.value);
            }}
          >
            {availableEfforts.map((level) => (
              <option key={level} value={level}>
                {level}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}
