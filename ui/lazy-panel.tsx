import React, { Suspense, lazy } from 'react';
import { confirmAndReloadUi, useI18n, type I18nContextValue } from './i18n/index.ts';

class PanelErrorClass extends React.Component<
  { children: React.ReactNode; t: I18nContextValue['t'] },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    const { t } = this.props;
    return (
      <div
        role="alert"
        className="alert"
        style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px', margin: '12px' }}
      >
        <span>{t('app.panelLoadError')}</span>
        <button
          type="button"
          className="primary"
          onClick={() => confirmAndReloadUi(t('app.reloadUnsavedConfirm'))}
        >
          {t('lang.reloadButton')}
        </button>
      </div>
    );
  }
}

function PanelError({ children }: { children: React.ReactNode }) {
  const { t } = useI18n();
  return <PanelErrorClass t={t}>{children}</PanelErrorClass>;
}

function PanelFallback() {
  const { t } = useI18n();
  return <p role="status">{t('app.panelOpening')}</p>;
}

/** A secondary chunk must never suspend or unmount the current conversation. */
export function lazyPanel(load: () => Promise<{ default: React.ComponentType<any> }>) {
  return function DeferredPanel(props: any) {
    // A fresh opening can retry a failed chunk; ordinary renders reuse it.
    const [Panel] = React.useState(() => lazy(load));
    return (
      <PanelError>
        <Suspense fallback={<PanelFallback />}>
          <Panel {...props} />
        </Suspense>
      </PanelError>
    );
  };
}
