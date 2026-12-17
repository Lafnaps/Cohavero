import React, { useEffect, useRef, useState } from 'react';
import { ChatMarkdown } from './chat-markdown';
import { useI18n, isImeComposing, DEFAULT_LOCALE } from './i18n/index.ts';
import { getCachedHelpBundle, loadHelpBundle, type LoadedHelpBundle } from './i18n/help-loader.ts';
import { homeTopics, searchHelp } from './i18n/help-search.ts';
import { LocaleLoadError } from './i18n/catalog-loader.ts';

export function HelpDialog({
  initial,
  onClose,
  opener,
}: {
  initial: string;
  onClose: () => void;
  opener: HTMLElement | null;
}) {
  const { locale, fmt, t } = useI18n();
  const [selected, setSelected] = useState(initial || 'home');
  const [query, setQuery] = useState('');
  const [bundle, setBundle] = useState<LoadedHelpBundle | null>(() => getCachedHelpBundle(locale));
  const [bundleLocale, setBundleLocale] = useState(locale);
  const [loadError, setLoadError] = useState<'stale' | 'network' | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const requestSeqRef = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const reader = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const seq = ++requestSeqRef.current;
    const cached = getCachedHelpBundle(locale);
    if (cached) {
      setBundle(cached);
      setBundleLocale(locale);
      setLoadError(null);
      return;
    }
    setLoadError(null);
    let active = true;
    void loadHelpBundle(locale)
      .then((loaded) => {
        if (!active || seq !== requestSeqRef.current) return;
        setBundle(loaded);
        setBundleLocale(locale);
        setLoadError(null);
      })
      .catch(async (err) => {
        if (!active || seq !== requestSeqRef.current) return;
        const stale = err instanceof LocaleLoadError && err.kind === 'stale_chunk';
        // Fallback to English help if a non-English locale chunk failed, without unmounting chat.
        if (locale !== DEFAULT_LOCALE) {
          try {
            const fallback = await loadHelpBundle(DEFAULT_LOCALE);
            if (!active || seq !== requestSeqRef.current) return;
            setBundle(fallback);
            setBundleLocale(DEFAULT_LOCALE);
            setLoadError(stale ? 'stale' : 'network');
            return;
          } catch {
            // Fall through to standalone error banner
          }
        }
        if (!active || seq !== requestSeqRef.current) return;
        setLoadError(stale ? 'stale' : 'network');
      });
    return () => {
      active = false;
    };
  }, [locale, retrySeq]);

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    // Own modal keys before older panels' document handlers can react to them.
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isImeComposing(e)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      } else if (e.key === 'Tab') {
        e.stopImmediatePropagation();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        e.stopImmediatePropagation();
        search.current?.focus();
      }
    };
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('keydown', key, true);
      modal.close();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [onClose, opener]);

  useEffect(() => {
    reader.current?.scrollTo({ top: 0 });
  }, [selected, query, bundleLocale]);

  const topics = bundle?.catalog.topics ?? [];
  const ui = bundle?.catalog.ui;
  const labels = bundle?.dialog;
  const effectiveSelected = topics.some((item) => item.id === selected) ? selected : 'home';
  const topic = topics.find((item) => item.id === effectiveSelected);
  const searching = !!query.trim();
  const found = bundle ? searchHelp(query, bundleLocale, topics) : [];
  const choose = (id: string) => {
    setSelected(id);
    setQuery('');
  };

  const cards = (ids: readonly string[]) =>
    ids
      .map((id) => topics.find((item) => item.id === id))
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
      .map((item) => (
        <button key={item.id} className="help-card" onClick={() => choose(item.id)}>
          <strong>{item.title}</strong>
          <span>{item.summary}</span>
        </button>
      ));

  return (
    <dialog
      ref={dialog}
      className="help-dialog"
      aria-labelledby="help-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <header className="help-header">
        <div>
          <h1 id="help-title">{ui?.dialogTitle || t('sidebar.help')}</h1>
          <span>{labels?.subtitle || t('app.title')}</span>
        </div>
        <button autoFocus aria-label={ui?.close || t('common.close')} onClick={onClose}>
          ×
        </button>
      </header>
      <div className="help-search">
        <label htmlFor="help-search">{ui?.searchAriaLabel || t('sidebar.help')}</label>
        <div>
          <input
            ref={search}
            id="help-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={ui?.searchPlaceholder || ''}
            autoComplete="off"
          />
          {query && (
            <button
              aria-label={ui?.clearSearch || t('common.close')}
              onClick={() => {
                setQuery('');
                search.current?.focus();
              }}
            >
              ×
            </button>
          )}
        </div>
        {bundle && (
          <select
            className="help-mobile-nav"
            aria-label={labels?.section}
            value={effectiveSelected}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="home">{ui?.backToHome}</option>
            {topics.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="help-body">
        <nav className="help-nav" aria-label={labels?.navigation}>
          {bundle && (
            <>
              <button
                aria-current={!searching && effectiveSelected === 'home' ? 'page' : undefined}
                onClick={() => choose('home')}
              >
                {ui?.backToHome}
              </button>
              {topics.map((item) => (
                <button
                  key={item.id}
                  aria-current={!searching && effectiveSelected === item.id ? 'page' : undefined}
                  onClick={() => choose(item.id)}
                >
                  {item.title}
                </button>
              ))}
            </>
          )}
        </nav>
        <div ref={reader} className="help-reader" tabIndex={0} aria-label={labels?.reader}>
          {loadError && (
            <div className="alert" role="alert" style={{ marginBottom: 12 }}>
              <p>
                {loadError === 'stale'
                  ? t('app.panelLoadError')
                  : ui?.loadError || t('app.panelLoadError')}
              </p>
              <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <button type="button" onClick={() => setRetrySeq((n) => n + 1)}>
                  {t('common.retry')}
                </button>
                {loadError === 'stale' && (
                  <button
                    type="button"
                    onClick={() => {
                      if (window.confirm(t('app.reloadUnsavedConfirm'))) window.location.reload();
                    }}
                  >
                    {t('lang.reloadButton')}
                  </button>
                )}
              </div>
            </div>
          )}
          {!bundle ? (
            !loadError && <p role="status">{ui?.loading || t('common.loading')}</p>
          ) : searching ? (
            <section>
              <h2>{labels?.results}</h2>
              <p role="status">
                {found.length
                  ? `${labels?.matches}: ${fmt.number(found.length)}`
                  : ui?.noResults}
              </p>
              <div className="help-cards">{cards(found.map((item) => item.id))}</div>
              {!found.length && <button onClick={() => choose('home')}>{ui?.backToHome}</button>}
            </section>
          ) : topic ? (
            <article>
              <button className="help-back" onClick={() => choose('home')}>
                <span className="rtl-flip" aria-hidden="true">←</span> {ui?.backToHome}
              </button>
              <h2>{topic.title}</h2>
              <p className="help-lead">{topic.summary}</p>
              {topic.id === 'system' && labels && (
                <ol className="help-system" aria-label={labels.system}>
                  <li>
                    <strong>{labels.browser}</strong>
                    <span>{labels.send}</span>
                  </li>
                  <li>
                    <strong>{labels.server}</strong>
                    <span>{labels.queue}</span>
                  </li>
                  <li>
                    <strong>{labels.agent}</strong>
                    <span>{labels.run}</span>
                  </li>
                </ol>
              )}
              <ChatMarkdown text={topic.body} />
              <section className="help-related">
                <h3>{ui?.relatedHeading}</h3>
                <div className="help-cards">{cards(topic.related)}</div>
              </section>
            </article>
          ) : (
            <section>
              <h2>{labels?.home}</h2>
              <p>{labels?.intro}</p>
              <div className="help-cards help-start">{cards(homeTopics.start)}</div>
              <h2>{labels?.more}</h2>
              <div className="help-cards">{cards(homeTopics.more)}</div>
            </section>
          )}
        </div>
      </div>
    </dialog>
  );
}
