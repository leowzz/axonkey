import { Component, type ErrorInfo, type ReactNode } from 'react'
import { logError } from '../runtimeLogging'

export type AppErrorBoundaryProps = {
  children: ReactNode
  scope?: string
  compact?: boolean
  resetKey?: string | number
  onReset?: () => void
}

type AppErrorBoundaryState = {
  failed: boolean
  retried: boolean
}

/** Recover a damaged React tree without discarding saved settings or restarting native services. */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { failed: false, retried: false }

  static getDerivedStateFromError(): Partial<AppErrorBoundaryState> {
    return { failed: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const scopeLabel = this.props.scope ? ` (${this.props.scope})` : ''
    logError(`Application render failed${scopeLabel}`, `${error.message}\n${info.componentStack}`)
    if (!this.state.retried) this.setState({ failed: false, retried: true })
  }

  componentDidUpdate(prevProps: AppErrorBoundaryProps) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false, retried: false })
    }
  }

  private handleReset = () => {
    this.setState({ failed: false, retried: false })
    this.props.onReset?.()
  }

  render() {
    if (!this.state.failed) return this.props.children
    if (this.props.compact) {
      return (
        <section className="app-recovery app-recovery-compact" role="alert">
          <h2>{this.props.scope ? `${this.props.scope}暂时无法显示` : '当前区域暂时无法显示'}</h2>
          <p>已保存的按键设置会保留，可以尝试重新加载此区域。</p>
          <button type="button" onClick={this.handleReset}>
            恢复显示
          </button>
        </section>
      )
    }
    return (
      <main className="app-recovery" role="alert">
        <h1>界面暂时无法显示</h1>
        <p>已保存的按键设置会保留，可以尝试恢复界面。</p>
        <button type="button" onClick={this.handleReset}>
          恢复界面
        </button>
      </main>
    )
  }
}
