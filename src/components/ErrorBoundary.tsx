import { Component, type ErrorInfo, type ReactNode } from 'react';

// Catches a render error in the workflow so one bad response shows a recoverable
// message instead of unmounting the whole app (React 19 drops the root on an
// uncaught render error).

interface Props {
  onReset: () => void;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Workflow render error', error, info.componentStack);
  }

  private handleReset = (): void => {
    this.setState({ error: null });
    this.props.onReset();
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div
        style={{
          padding: '16px 20px', background: 'rgba(248,113,113,0.08)', border: '1px solid #f8717140',
          borderRadius: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12,
        }}
      >
        <span style={{ color: '#f87171', fontSize: '13px' }}>
          Something in this result could not be displayed ({this.state.error.message}).
        </span>
        <button
          onClick={this.handleReset}
          style={{
            padding: '5px 14px', background: 'rgba(248,113,113,0.1)', border: '1px solid #f8717150',
            borderRadius: '4px', color: '#f87171', fontSize: '11px', fontWeight: 600,
            cursor: 'pointer', fontFamily: 'inherit', flexShrink: 0,
          }}
        >
          Start Over
        </button>
      </div>
    );
  }
}
