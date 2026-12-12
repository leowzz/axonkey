import { useCallback, useEffect, useState } from 'react'
import { RotateCcw, ShieldAlert, ShieldCheck } from 'lucide-react'
import { captureDetachDriver, captureListBoundDrivers, isTauriCaptureRuntime, type CaptureCandidate } from './model'

export type CaptureSafetyBannerProps = {
  /** 外部直接传入当前已挂载 Quarbor 的候选设备；不传时在 Windows 原生环境下自动轮询查询。 */
  boundCandidates?: readonly CaptureCandidate[]
  native?: boolean
  platform?: 'windows' | 'macos' | 'unsupported'
  busyInstanceId?: string | null
  compact?: boolean
  onDetachDriver?: (candidate: CaptureCandidate) => Promise<boolean | void> | void
  onRestored?: (candidate: CaptureCandidate) => void
  onToast?: (message: string) => void
}

export function CaptureSafetyBanner({
  boundCandidates,
  native,
  platform = 'windows',
  busyInstanceId = null,
  compact = false,
  onDetachDriver,
  onRestored,
  onToast,
}: CaptureSafetyBannerProps) {
  const nativeRuntime = isTauriCaptureRuntime(native)
  const controlled = boundCandidates !== undefined
  const [internalBound, setInternalBound] = useState<CaptureCandidate[]>([])
  const [internalBusyId, setInternalBusyId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'error'; text: string } | null>(null)

  const refreshBound = useCallback(async () => {
    if (controlled || !nativeRuntime || platform === 'macos') return
    try {
      const list = await captureListBoundDrivers(nativeRuntime)
      setInternalBound(list)
    } catch {
      /* Safety banner polling is best-effort. */
    }
  }, [controlled, nativeRuntime, platform])

  useEffect(() => {
    if (controlled || !nativeRuntime || platform === 'macos') return
    void refreshBound()
  }, [controlled, nativeRuntime, platform, refreshBound])

  // macOS never mounts Quarbor drivers.
  if (platform === 'macos') return null

  const items = (controlled ? boundCandidates : internalBound).filter(
    item => item.boundToQuarbor || item.recoveryActive,
  )

  if (items.length === 0) return null

  const activeBusyId = busyInstanceId ?? internalBusyId

  const handleRestore = async (candidate: CaptureCandidate) => {
    setFeedback(null)
    if (onDetachDriver) {
      await onDetachDriver(candidate)
      return
    }
    if (!nativeRuntime) return
    setInternalBusyId(candidate.instanceId)
    try {
      const result = await captureDetachDriver(candidate.instanceId, nativeRuntime)
      await refreshBound()
      if (result.cancelledByUser) {
        setFeedback({ tone: 'info', text: '已取消 UAC 授权，驱动保持原状。' })
        return
      }
      if (!result.ok) {
        setFeedback({ tone: 'error', text: result.message || '恢复系统原生驱动失败，请重试。' })
        return
      }
      onRestored?.(candidate)
      onToast?.(`已恢复 ${candidate.displayName} 的系统原生驱动`)
      setFeedback({ tone: 'info', text: `已恢复 ${candidate.displayName} 的系统原生驱动。` })
    } catch (error) {
      setFeedback({ tone: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setInternalBusyId(null)
    }
  }

  return (
    <div
      className={`capture-safety-banner${compact ? ' is-compact' : ''}`}
      role="region"
      aria-label="Quarbor 驱动恢复安全网"
      data-testid="capture-safety-banner"
    >
      <div className="capture-safety-banner-main">
        <ShieldAlert size={15} className="capture-safety-banner-icon" aria-hidden="true" />
        <div className="capture-safety-banner-copy">
          <strong>
            已接管 {items.length} 台设备驱动：
            {items
              .map(item =>
                !item.boundToQuarbor && item.recoveryActive ? `${item.displayName}（待重连）` : item.displayName,
              )
              .join('、')}
          </strong>
          {!compact && <span>随时可点击右侧按钮撤销拦截，立即恢复 Windows 原生驱动（含休眠/离线设备）。</span>}
        </div>
      </div>

      <div className="capture-safety-banner-actions">
        {items.map(item => {
          const isRestoring = activeBusyId === item.instanceId
          return (
            <button
              key={item.instanceId}
              type="button"
              className="capture-btn-restore"
              disabled={activeBusyId !== null}
              onClick={() => void handleRestore(item)}
            >
              <RotateCcw size={12} aria-hidden="true" />
              {isRestoring
                ? '正在恢复…'
                : items.length > 1
                  ? `恢复原驱动（${item.displayName}）`
                  : '一键恢复系统原生驱动'}
            </button>
          )
        })}
      </div>

      {feedback && (
        <p className={`capture-safety-banner-feedback is-${feedback.tone}`} role="status">
          <ShieldCheck size={13} aria-hidden="true" />
          <span>{feedback.text}</span>
        </p>
      )}
    </div>
  )
}
