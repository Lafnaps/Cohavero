import React from 'react';
import {getActiveI18n} from './i18n/index.ts';

export interface ChatErrorBoundaryProps {
  paneLabel: string;
  resetKey: string;
  children?: React.ReactNode;
  render?: () => React.ReactNode;
}

function ChatErrorBoundaryRenderSlot({render}: {render: () => React.ReactNode}) {
  return <>{render()}</>;
}

interface ChatErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/**
 * Isolated React ErrorBoundary wrapping Primary and Split chat panes
 * so an unexpected render failure in one pane never whitescreens the workspace.
 */
export class ChatErrorBoundary extends React.Component<ChatErrorBoundaryProps, ChatErrorBoundaryState> {
  override state: ChatErrorBoundaryState = {hasError: false, message: ''};

  static getDerivedStateFromError(error: unknown): ChatErrorBoundaryState {
    const msg = error instanceof Error ? error.message : String(error || getActiveI18n().t('errBoundary.unknown'));
    return {hasError: true, message: msg};
  }

  override componentDidCatch(error: unknown) {
    try {
      console.error(`[ChatErrorBoundary:${this.props.paneLabel}]`, error);
    } catch {}
  }

  override componentDidUpdate(prevProps: ChatErrorBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({hasError: false, message: ''});
    }
  }

  override render() {
    if (this.state.hasError) {
      return (
        <section
          className="chat-error-boundary"
          role="alert"
          data-error-boundary="chat-pane"
          data-pane-label={this.props.paneLabel}
        >
          <h3>{getActiveI18n().t('errBoundary.title', {pane: this.props.paneLabel})}</h3>
          <p>{this.state.message}</p>
          <button
            type="button"
            className="primary"
            onClick={() => this.setState({hasError: false, message: ''})}
          >
            {getActiveI18n().t('errBoundary.recover')}
          </button>
        </section>
      );
    }
    if (this.props.render) {
      return <ChatErrorBoundaryRenderSlot render={this.props.render} />;
    }
    return this.props.children;
  }
}
