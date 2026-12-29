import React, {useId, useEffect, useRef, useState} from 'react';
import {browserStorage} from './local-store';
import {LazyDetails} from './lazy-details';
import {useI18n} from './i18n/index.ts';
import './system-message.css';

type Props = {
  source: string;
  messageId: string;
  text: string;
  children: React.ReactNode;
  attachmentCount?: number;
  attachments?: React.ReactNode;
  afterText?: React.ReactNode;
  allowTechnicalCollapse?: boolean;
};

// Presentation only. Neither expansion nor storage changes a read receipt or ID.
export function SystemMessage(props: Props) {
  const {t} = useI18n();
  const storageKey = 'aw-system-message-v1:' + JSON.stringify([props.source, props.messageId]);
  if(props.allowTechnicalCollapse !== false && /^Sealed operation verified\s*$/i.test(props.text.trim()))
    return <LazyDetails className="system-message system-message-technical" summary={t('sysmsg.sealedSummary')}>{()=> <>{props.children}{props.afterText}{props.attachments}</>}</LazyDetails>;
  return <SystemMessageBody key={storageKey} {...props} storageKey={storageKey}/>;
}

const COLLAPSED_PREVIEW_MAX_CHARS = 600;
const COLLAPSED_PREVIEW_MAX_LINES = 6;

/**
 * Produces a bounded plain-text preview for collapsed system messages so huge
 * historical wake/report notices (e.g. 100 KB+) never force Chrome's LayoutNG
 * to lay out millions of hidden characters inside clipped or 1px-wide sr-only nodes.
 */
export function collapsedSystemPreview(text: string): {preview: string; truncated: boolean} {
  if (!text) return {preview: '', truncated: false};
  let end = text.length;
  let truncated = false;
  if (end > COLLAPSED_PREVIEW_MAX_CHARS) {
    end = COLLAPSED_PREVIEW_MAX_CHARS;
    truncated = true;
  }
  let newlines = 0;
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) {
      newlines++;
      if (newlines >= COLLAPSED_PREVIEW_MAX_LINES) {
        end = i;
        truncated = true;
        break;
      }
    }
  }
  if (!truncated) return {preview: text, truncated: false};
  return {preview: text.slice(0, end).trimEnd() + '…', truncated: true};
}

function hasAtLeastNewlines(text: string, min: number): boolean {
  let pos = 0;
  for (let count = 0; count < min; count++) {
    const idx = text.indexOf('\n', pos);
    if (idx < 0) return false;
    pos = idx + 1;
  }
  return true;
}

function SystemMessageBody({storageKey, text, children, attachmentCount = 0, attachments, afterText}: Props & {storageKey: string}) {
  const {t} = useI18n();
  const [expanded, setExpanded] = useState(() => browserStorage.getItem(storageKey) === 'open');
  const [long, setLong] = useState(false);
  // Small notices keep their inline formatting; only substantial bodies need
  // a plain compact preview and deferred Markdown construction.
  const compact = text.length > 200 || hasAtLeastNewlines(text.trimEnd(), 3);
  const {preview, truncated} = compact && !expanded ? collapsedSystemPreview(text) : {preview: text, truncated: false};
  const content = useRef<HTMLDivElement>(null), contentId = useId();
  useEffect(() => {
    const node = content.current;
    if (!node || expanded || !compact || truncated) return;
    const measure = () => {
      // ResizeObserver runs after layout; never change styles before reading.
      if (node.clientWidth) setLong(node.scrollHeight > node.clientHeight + 1);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, expanded, compact, truncated]);
  const collapsed = compact && !expanded;
  const formatted = !truncated && /[`*_#\[<>]|^\s*[-+>]\s/m.test(preview);
  const multiLineClip = !truncated && hasAtLeastNewlines(preview.trimEnd(), 3);
  function toggle() {
    const next = !expanded;
    browserStorage.setItem(storageKey, next ? 'open' : 'closed');
    setExpanded(next);
  }
  return <div className="system-message" data-system-expanded={expanded}>
    <div id={contentId} ref={content} className="system-message-content" data-collapsed={collapsed} data-preview={collapsed || undefined}
      inert={collapsed} aria-hidden={collapsed || undefined}>{collapsed ? preview : children}</div>
    {/* Clipped links/buttons are inert. Assistive reading gets the bounded preview until expanded. */}
    {collapsed && <span className="system-message-readable">{preview}</span>}
    {(expanded || truncated || (compact && (long || formatted || multiLineClip))) && <button type="button" className="system-message-toggle" aria-expanded={expanded}
      aria-controls={contentId} onClick={toggle}>{expanded ? t('sysmsg.collapse') : t('sysmsg.expand')}</button>}
    {afterText}
    {attachmentCount > 0 && (expanded ? attachments : <details className="system-message-attachments">
      <summary>{t('sysmsg.attachments', {count: attachmentCount})}</summary>{attachments}
    </details>)}
  </div>;
}
