import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { releasesUrl } from '../releaseUpdate'
import type { useReleaseUpdate } from '../hooks/useReleaseUpdate'
import { openGitHub, openReleases } from '../openGitHub'
import { Check, Copy, Github, Sparkles, Terminal } from 'lucide-react'
import { buildAgentCliPrompt } from '../agentPrompt.ts'
import { writeClipboardText } from '../clipboard'
import appPackage from '../../package.json'
import { WechatGroupCard } from './WechatGroupCard'

const appIconUrl = new URL('../../src-tauri/icons/128x128@2x.png', import.meta.url).href

export function AboutPage({
  update,
  onOpenAgentConfig,
}: {
  update: ReturnType<typeof useReleaseUpdate>
  onOpenAgentConfig?: () => void
}) {
  const busy = ['downloading', 'installing', 'restarting'].includes(update.phase)
  const progress = update.total
    ? `${Math.min(100, Math.floor((update.downloaded / update.total) * 100))}%`
    : `${(update.downloaded / 1024 / 1024).toFixed(1)} MB`
  const status =
    update.phase === 'downloading'
      ? `正在下载更新… ${progress}`
      : update.phase === 'installing'
        ? '正在验证并安装更新…'
        : update.phase === 'restarting'
          ? '更新已安装，正在重启…'
          : update.phase === 'ready'
            ? '更新已安装，等待重启'
            : update.hasUpdate
              ? `发现新版本 ${update.latestVersion}`
              : update.checking
                ? '正在检查更新…'
                : update.error
                  ? '检查更新失败'
                  : update.checkedAt
                    ? '当前主版本已是最新'
                    : '等待检查更新'
  return (
    <div className="about-page">
      <section className="about-intro" aria-labelledby="about-title">
        <img className="about-app-icon" src={appIconUrl} alt="Axonkey 应用图标" width={64} height={64} />
        <div>
          <h2 id="about-title">Axonkey</h2>
          <span className="about-version">{appPackage.version}</span>
        </div>
        <div className="about-github-support">
          <a
            className="about-github-button"
            href="https://github.com/leowzz/axonkey"
            onClick={openGitHub}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Github size={17} aria-hidden="true" /> GitHub
          </a>
          <span>给个 Star ⭐</span>
        </div>
      </section>
      <div className="about-details">
        <div className="about-details-main">
          <section className={`about-update ${update.hasUpdate ? 'available' : ''}`} aria-label="版本更新">
            <div role="status">
              <strong>{status}</strong>
              <p>
                {update.error ??
                  (update.hasUpdate ? (
                    update.canInstall ? (
                      '可继续使用当前版本。点击“更新并重启”后才会下载并安装新版，完成后重启应用。'
                    ) : (
                      `当前版本 ${appPackage.version}，可前往 GitHub 下载更新。`
                    )
                  ) : (
                    <>
                      跨主版本更新需
                      <a
                        className="about-update-link"
                        href={releasesUrl}
                        onClick={openReleases}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        下载
                      </a>
                      并手动安装。
                    </>
                  ))}
              </p>
              {update.phase === 'downloading' && (
                <progress
                  aria-label="更新下载进度"
                  max={update.total ?? undefined}
                  value={update.total ? update.downloaded : undefined}
                />
              )}
            </div>
            <div className="about-update-actions">
              <button
                type="button"
                disabled={update.checking || update.phase !== 'idle'}
                onClick={() => update.check(true)}
              >
                {update.checking ? '检查中…' : '检查更新'}
              </button>
              {update.hasUpdate && !busy && (
                <a href={releasesUrl} onClick={openReleases} target="_blank" rel="noopener noreferrer">
                  前往下载
                </a>
              )}
              {update.canInstall && (
                <button
                  className="about-install-update"
                  type="button"
                  disabled={busy || update.checking}
                  onClick={update.install}
                >
                  {update.phase === 'ready' ? '重启应用' : busy ? '更新中…' : '更新并重启'}
                </button>
              )}
            </div>
          </section>
          {onOpenAgentConfig ? (
            <section className="about-agent-row" aria-labelledby="about-agent-row-title">
              <div className="about-agent-row-copy">
                <Sparkles size={16} aria-hidden="true" />
                <div>
                  <strong id="about-agent-row-title">AI / Agent CLI 配置</strong>
                  <span>用 Claude Code、Codex、Cursor 等 AI 助手直接读写按键与快捷窗配置</span>
                </div>
              </div>
              <button type="button" className="ax-btn ax-btn-sm" aria-haspopup="dialog" onClick={onOpenAgentConfig}>
                打开用法与示例
              </button>
            </section>
          ) : (
            <AgentConfigurationCard />
          )}
        </div>
        <WechatGroupCard />
      </div>
    </div>
  )
}

export { buildAgentCliPrompt }

export function AgentConfigurationCard() {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle')
  const [cliPath, setCliPath] = useState<string | null>(null)
  const pendingPathRef = useRef<Promise<string | null> | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return
    let cancelled = false
    const request = invoke<string>('cli_executable_path').then(
      path => (typeof path === 'string' && path.trim() ? path.trim() : null),
      () => null,
    )
    pendingPathRef.current = request
    void request.then(resolved => {
      if (!cancelled && resolved) setCliPath(resolved)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const text = buildAgentCliPrompt(cliPath)

  return (
    <section className="about-cli" aria-labelledby="about-cli-title">
      <div className="about-cli-header">
        <h3 id="about-cli-title">
          <Terminal size={22} aria-hidden="true" /> 用 Agent 配置
        </h3>
        <button
          type="button"
          aria-label="复制提示词"
          onClick={() => {
            void (async () => {
              const resolved = cliPath ?? (await pendingPathRef.current)
              await writeClipboardText(buildAgentCliPrompt(resolved))
              setCopyState('copied')
            })().catch(() => setCopyState('error'))
          }}
        >
          {copyState === 'copied' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          <span role="status">{copyState === 'copied' ? '已复制' : '复制提示词'}</span>
        </button>
      </div>
      <p>复制给 Agent，再描述你的需求。</p>
      <div className="about-cli-snippet">
        <pre>
          <code>{text}</code>
        </pre>
        {copyState === 'error' && <p role="alert">复制失败，请拖选文本后使用系统复制快捷键。</p>}
      </div>
    </section>
  )
}
