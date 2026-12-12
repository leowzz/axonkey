import { useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderTree,
  List,
  Plug,
  PlugZap,
  Radar,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
} from 'lucide-react'
import {
  buildCaptureDeviceTree,
  diffCandidatesWithSnapshot,
  formatHidUsageRole,
  formatVidPid,
  safetyBadgeLabel,
  transportLabel,
  type CaptureAncestorNode,
  type CaptureCandidate,
  type CaptureDeviceSnapshot,
  type CaptureSessionStatus,
  type CaptureSnapshotEntry,
  type CaptureTreeFolderNode,
  type CaptureTreeLeafItem,
} from './model'

export type CaptureDeviceListProps = {
  native: boolean
  platform?: 'windows' | 'macos' | 'unsupported'
  previewSimulated?: boolean
  candidates: readonly CaptureCandidate[]
  baselineSnapshot?: CaptureDeviceSnapshot | null
  selectedTargetId: string | null
  sessionStatus: CaptureSessionStatus | null
  loading: boolean
  busyInstanceId: string | null
  includeGatt: boolean
  defaultViewMode?: 'list' | 'tree'
  onIncludeGattChange: (value: boolean) => void
  onRefresh: (includeGatt?: boolean) => void
  onCaptureBaseline?: () => void
  onSimulateNewDevice?: () => void
  onSelectCandidate: (candidate: CaptureCandidate) => void
  onRequestAttachDriver: (candidate: CaptureCandidate) => void
  onDetachDriver: (candidate: CaptureCandidate) => void
  onStartSession: (candidate: CaptureCandidate) => void
  onStopSession: () => void
}

type CandidateFilter = 'all' | 'safe' | 'bound' | 'changed'
type CandidateViewMode = 'tree' | 'list'

function matchesCandidateQuery(
  item: {
    displayName: string
    instanceId: string
    transport: string
    vid: number | null
    pid: number | null
    usagePage: number | null
    usage: number | null
    ancestors?: readonly CaptureAncestorNode[]
  },
  gattTexts: readonly (string | null | undefined)[],
  q: string,
): boolean {
  if (!q) return true
  const vidPid = formatVidPid(item.vid, item.pid).toLowerCase()
  const usageRole = formatHidUsageRole(item.usagePage, item.usage)?.toLowerCase() ?? ''
  const ancestorText = (item.ancestors ?? [])
    .map(a => a.label)
    .join(' ')
    .toLowerCase()
  const gattText = gattTexts.filter(Boolean).join(' ').toLowerCase()
  return (
    item.displayName.toLowerCase().includes(q) ||
    item.instanceId.toLowerCase().includes(q) ||
    vidPid.includes(q) ||
    transportLabel(item.transport).toLowerCase().includes(q) ||
    usageRole.includes(q) ||
    ancestorText.includes(q) ||
    gattText.includes(q)
  )
}

export function CaptureDeviceList({
  native,
  platform = 'windows',
  previewSimulated = false,
  candidates,
  baselineSnapshot = null,
  selectedTargetId,
  sessionStatus,
  loading,
  busyInstanceId,
  includeGatt,
  defaultViewMode = 'list',
  onIncludeGattChange,
  onRefresh,
  onCaptureBaseline,
  onSimulateNewDevice,
  onSelectCandidate,
  onRequestAttachDriver,
  onDetachDriver,
  onStartSession,
  onStopSession,
}: CaptureDeviceListProps) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<CandidateFilter>('all')
  const [viewMode, setViewMode] = useState<CandidateViewMode>(defaultViewMode)
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(() => new Set())
  const [locatingNewDevice, setLocatingNewDevice] = useState(false)

  const interactive = native || previewSimulated
  const supportsQuarbor = platform !== 'macos'

  const snapshotDiff = useMemo(
    () => diffCandidatesWithSnapshot(candidates, baselineSnapshot),
    [baselineSnapshot, candidates],
  )
  const changedCount = snapshotDiff.addedIds.size + snapshotDiff.removedEntries.length

  const leafItems = useMemo<CaptureTreeLeafItem[]>(() => {
    const q = query.trim().toLowerCase()
    const items: CaptureTreeLeafItem[] = []

    for (const candidate of candidates) {
      const isAdded = snapshotDiff.addedIds.has(candidate.targetId)
      if (filter === 'safe' && candidate.safetyTier !== 'safe') continue
      if (filter === 'bound' && !candidate.boundToQuarbor) continue
      if (filter === 'changed' && !isAdded) continue
      if (
        !matchesCandidateQuery(
          candidate,
          [candidate.gattInfo?.manufacturer, candidate.gattInfo?.modelNumber, candidate.gattInfo?.softwareRevision],
          q,
        )
      ) {
        continue
      }
      items.push({
        kind: 'live',
        key: `live:${candidate.targetId}`,
        diff: isAdded ? 'added' : 'unchanged',
        displayName: candidate.displayName,
        transport: candidate.transport,
        vid: candidate.vid,
        pid: candidate.pid,
        usagePage: candidate.usagePage,
        usage: candidate.usage,
        ancestors: candidate.ancestors ?? [],
        candidate,
      })
    }

    if (baselineSnapshot && (filter === 'all' || filter === 'changed')) {
      for (const entry of snapshotDiff.removedEntries) {
        if (!matchesCandidateQuery(entry, [], q)) continue
        items.push({
          kind: 'removed',
          key: `removed:${entry.targetId}`,
          diff: 'removed',
          displayName: entry.displayName,
          transport: entry.transport,
          vid: entry.vid,
          pid: entry.pid,
          usagePage: entry.usagePage,
          usage: entry.usage,
          ancestors: entry.ancestors,
          entry,
        })
      }
    }

    // Float newly discovered devices to top when locating.
    items.sort((a, b) => {
      const aAdded = a.diff === 'added' ? 1 : 0
      const bAdded = b.diff === 'added' ? 1 : 0
      return bAdded - aAdded
    })

    return items
  }, [baselineSnapshot, candidates, filter, query, snapshotDiff])

  const treeRoots = useMemo(() => buildCaptureDeviceTree(leafItems), [leafItems])
  const boundCount = candidates.filter(item => item.boundToQuarbor).length

  const toggleFolder = (folderId: string) => {
    setCollapsedFolders(prev => {
      const next = new Set(prev)
      if (next.has(folderId)) {
        next.delete(folderId)
      } else {
        next.add(folderId)
      }
      return next
    })
  }

  const handleStartLocateWizard = () => {
    onCaptureBaseline?.()
    setLocatingNewDevice(true)
  }

  const handleFinishLocateRefresh = () => {
    if (!native && previewSimulated && onSimulateNewDevice) {
      onSimulateNewDevice()
      setFilter('changed')
      setLocatingNewDevice(false)
      return
    }
    onRefresh(includeGatt)
    setLocatingNewDevice(false)
    setFilter('changed')
  }

  const renderLeafItem = (item: CaptureTreeLeafItem, showAncestorHint: boolean) => {
    if (item.kind === 'removed') {
      return <CaptureRemovedCard key={item.key} entry={item.entry} showAncestorHint={showAncestorHint} />
    }
    const candidate = item.candidate
    const selected = selectedTargetId === candidate.targetId
    const isActiveSession =
      Boolean(sessionStatus?.active) &&
      (sessionStatus?.targetId === candidate.targetId || sessionStatus?.instanceId === candidate.instanceId)
    const busy = busyInstanceId === candidate.instanceId
    return (
      <CaptureCandidateCard
        key={item.key}
        candidate={candidate}
        diff={item.diff}
        selected={selected}
        isActiveSession={isActiveSession}
        busy={busy}
        busyLocked={busyInstanceId !== null}
        interactive={interactive}
        supportsQuarbor={supportsQuarbor}
        showAncestorHint={showAncestorHint}
        onSelectCandidate={onSelectCandidate}
        onRequestAttachDriver={onRequestAttachDriver}
        onDetachDriver={onDetachDriver}
        onStartSession={onStartSession}
        onStopSession={onStopSession}
      />
    )
  }

  const renderTreeFolder = (folder: CaptureTreeFolderNode, depth: number) => {
    const collapsed = collapsedFolders.has(folder.id)
    const FolderIcon = collapsed ? Folder : FolderOpen
    const ChevronIcon = collapsed ? ChevronRight : ChevronDown
    return (
      <div
        key={folder.id}
        className={`capture-tree-branch${folder.kind === 'bus' ? ' is-bus' : ''}`}
        role="treeitem"
        aria-expanded={!collapsed}
      >
        <button
          type="button"
          className={`capture-tree-folder${folder.kind === 'bus' ? ' is-bus' : ''}`}
          data-folder-id={folder.id}
          onClick={() => toggleFolder(folder.id)}
        >
          <ChevronIcon size={13} className="capture-tree-chevron" aria-hidden="true" />
          <FolderIcon size={14} className="capture-tree-folder-icon" aria-hidden="true" />
          <span className="capture-tree-folder-label" title={folder.label}>
            {folder.label}
          </span>
          <span className="capture-tree-folder-badges">
            {folder.addedCount > 0 && <span className="capture-diff-badge is-added">+{folder.addedCount}</span>}
            {folder.removedCount > 0 && <span className="capture-diff-badge is-removed">-{folder.removedCount}</span>}
            <span className="capture-tree-count">{folder.totalCount}</span>
          </span>
        </button>

        {!collapsed && (
          <div className="capture-tree-children" role="group">
            {folder.children.map(child => renderTreeFolder(child, depth + 1))}
            {folder.items.map(item => renderLeafItem(item, false))}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="capture-device-step">
      <div className="capture-device-toolbar">
        <div className="capture-search-box">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder="搜索设备名、厂商、VID:PID 或型号"
            aria-label="搜索候选设备"
          />
        </div>

        <button
          type="button"
          className={`capture-locate-btn${locatingNewDevice ? ' is-active' : ''}`}
          disabled={!interactive || loading}
          onClick={locatingNewDevice ? () => setLocatingNewDevice(false) : handleStartLocateWizard}
        >
          <Radar size={13} aria-hidden="true" />
          <span>{locatingNewDevice ? '取消定位' : '帮我找新设备'}</span>
        </button>

        <div className="capture-view-toggle" role="group" aria-label="设备展示视图">
          <button
            type="button"
            className="capture-view-btn"
            aria-pressed={viewMode === 'list'}
            title="推荐列表"
            onClick={() => setViewMode('list')}
          >
            <List size={13} aria-hidden="true" />
            <span>列表</span>
          </button>
          <button
            type="button"
            className="capture-view-btn"
            aria-pressed={viewMode === 'tree'}
            title="目录树形图"
            onClick={() => setViewMode('tree')}
          >
            <FolderTree size={13} aria-hidden="true" />
            <span>设备树</span>
          </button>
        </div>

        <button
          type="button"
          className="capture-icon-btn"
          aria-label="刷新候选设备"
          title="刷新候选设备"
          disabled={!interactive || loading}
          onClick={() => onRefresh(includeGatt)}
        >
          <RefreshCw size={14} className={loading ? 'is-spinning' : undefined} />
        </button>
      </div>

      {locatingNewDevice && (
        <div className="capture-locate-guide" role="status">
          <div className="capture-locate-guide-copy">
            <strong>已记录当前设备基线</strong>
            <span>请现在插上新 USB 设备，或按一下新蓝牙遥控器任意键唤醒，然后点击「刷新对比」。</span>
          </div>
          <button type="button" className="capture-btn-primary" disabled={loading} onClick={handleFinishLocateRefresh}>
            <RefreshCw size={13} aria-hidden="true" />
            刷新对比
          </button>
        </div>
      )}

      <div className="capture-filter-bar">
        <div className="capture-filter-pills" role="group" aria-label="设备筛选">
          <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
            全部 ({candidates.length})
          </button>
          <button type="button" aria-pressed={filter === 'safe'} onClick={() => setFilter('safe')}>
            推荐安全
          </button>
          {supportsQuarbor && (
            <button type="button" aria-pressed={filter === 'bound'} onClick={() => setFilter('bound')}>
              已挂载 ({boundCount})
            </button>
          )}
          {(changedCount > 0 || filter === 'changed') && (
            <button
              type="button"
              className={changedCount > 0 ? 'has-diff' : undefined}
              aria-pressed={filter === 'changed'}
              onClick={() => setFilter('changed')}
            >
              新发现 ({changedCount})
            </button>
          )}
        </div>

        {supportsQuarbor && (
          <label className="capture-inline-check">
            <input
              type="checkbox"
              checked={includeGatt}
              disabled={!interactive || loading}
              onChange={event => {
                const next = event.target.checked
                onIncludeGattChange(next)
                if (native) onRefresh(next)
              }}
            />
            <span>读取蓝牙 GATT 信息</span>
          </label>
        )}
      </div>

      {!interactive ? (
        <div className="capture-empty-box">
          <strong>需在桌面应用枚举实体设备</strong>
          <span>浏览器预览无法扫描本机 USB / 蓝牙 HID 设备。</span>
        </div>
      ) : leafItems.length === 0 ? (
        <div className="capture-empty-box">
          <strong>{loading ? '正在扫描物理设备…' : '未找到匹配的候选设备'}</strong>
          {!loading && (
            <span>
              {filter === 'changed'
                ? '尚未检测到新增设备。请插拔 USB 或唤醒蓝牙设备后点击刷新，或切回「全部」。'
                : '蓝牙设备请先在系统蓝牙设置完成配对后点击刷新。'}
            </span>
          )}
        </div>
      ) : viewMode === 'tree' ? (
        <div className="capture-tree" role="tree" aria-label="物理设备目录树">
          {treeRoots.map(root => renderTreeFolder(root, 0))}
        </div>
      ) : (
        <div className="capture-candidate-list" role="list" aria-label="物理设备候选列表">
          {leafItems.map(item => renderLeafItem(item, true))}
        </div>
      )}
    </div>
  )
}

type CaptureCandidateCardProps = {
  candidate: CaptureCandidate
  diff: 'added' | 'unchanged'
  selected: boolean
  isActiveSession: boolean
  busy: boolean
  busyLocked: boolean
  interactive: boolean
  supportsQuarbor: boolean
  showAncestorHint: boolean
  onSelectCandidate: (candidate: CaptureCandidate) => void
  onRequestAttachDriver: (candidate: CaptureCandidate) => void
  onDetachDriver: (candidate: CaptureCandidate) => void
  onStartSession: (candidate: CaptureCandidate) => void
  onStopSession: () => void
}

function CaptureCandidateCard({
  candidate,
  diff,
  selected,
  isActiveSession,
  busy,
  busyLocked,
  interactive,
  supportsQuarbor,
  showAncestorHint,
  onSelectCandidate,
  onRequestAttachDriver,
  onDetachDriver,
  onStartSession,
  onStopSession,
}: CaptureCandidateCardProps) {
  const blocked = candidate.safetyTier === 'blocked'
  const SafetyIcon =
    candidate.safetyTier === 'safe' ? ShieldCheck : candidate.safetyTier === 'caution' ? ShieldAlert : ShieldX
  const usageRole = formatHidUsageRole(candidate.usagePage, candidate.usage)
  const ancestorPath =
    showAncestorHint && candidate.ancestors && candidate.ancestors.length > 0
      ? candidate.ancestors.map(a => a.label).join(' / ')
      : null
  const gattParts = [
    candidate.gattInfo?.manufacturer,
    candidate.gattInfo?.modelNumber,
    candidate.gattInfo?.softwareRevision ? `固件 ${candidate.gattInfo.softwareRevision}` : null,
  ].filter(Boolean)

  return (
    <div
      role="listitem"
      tabIndex={0}
      aria-label={`${candidate.displayName}，${safetyBadgeLabel(candidate.safetyTier)}`}
      data-target-id={candidate.targetId}
      data-selected={selected || undefined}
      data-safety={candidate.safetyTier}
      data-diff={diff === 'added' ? 'added' : undefined}
      className={`capture-candidate-card${selected ? ' is-selected' : ''}${isActiveSession ? ' is-session-active' : ''}${diff === 'added' ? ' is-added' : ''}`}
      onClick={() => onSelectCandidate(candidate)}
      onKeyDown={event => {
        if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault()
          onSelectCandidate(candidate)
        }
      }}
    >
      <div className="capture-candidate-top">
        <div className="capture-candidate-title-row">
          <strong className="capture-candidate-name">{candidate.displayName}</strong>
          {diff === 'added' && <span className="capture-diff-badge is-added">+ 新增</span>}
          <span className="capture-tag is-transport">{transportLabel(candidate.transport)}</span>
          <span className="capture-tag is-vidpid">{formatVidPid(candidate.vid, candidate.pid)}</span>
          {usageRole && <span className="capture-tag is-role">{usageRole}</span>}
        </div>

        <span className={`capture-safety-badge is-${candidate.safetyTier}`}>
          <SafetyIcon size={12} aria-hidden="true" />
          {safetyBadgeLabel(candidate.safetyTier)}
        </span>
      </div>

      <div className="capture-candidate-meta">
        {supportsQuarbor && (
          <span className={`capture-driver-state ${candidate.boundToQuarbor ? 'is-bound' : 'is-native'}`}>
            {candidate.boundToQuarbor
              ? 'Quarbor 已接管'
              : candidate.recoveryActive
                ? '已恢复 · 待重连'
                : '系统原生驱动'}
          </span>
        )}
        {candidate.registeredKind && (
          <span className="capture-registered-pill">已支持型号：{candidate.registeredKind}</span>
        )}
        {gattParts.length > 0 && <span className="capture-gatt-meta">{gattParts.join(' · ')}</span>}
        {candidate.gattInfo?.bluetoothAddress && (
          <code className="capture-mac-chip">{candidate.gattInfo.bluetoothAddress}</code>
        )}
      </div>

      {candidate.safetyReason && (
        <p className={`capture-safety-reason is-${candidate.safetyTier}`} role={blocked ? 'note' : undefined}>
          {candidate.safetyReason}
        </p>
      )}

      <details className="capture-tech-details" onClick={event => event.stopPropagation()}>
        <summary>硬件节点详情</summary>
        <div className="capture-tech-details-body">
          {candidate.usagePage !== null && candidate.usage !== null && (
            <span>
              Usage:{' '}
              <code>{`0x${candidate.usagePage.toString(16).toUpperCase().padStart(2, '0')}:0x${candidate.usage.toString(16).toUpperCase().padStart(2, '0')}`}</code>
            </span>
          )}
          {ancestorPath && <span className="capture-ancestor-path">{ancestorPath}</span>}
          <code className="capture-instance-id" title={candidate.instanceId}>
            {candidate.instanceId}
          </code>
        </div>
      </details>

      <div className="capture-candidate-actions" onClick={event => event.stopPropagation()}>
        {supportsQuarbor &&
          (!candidate.boundToQuarbor ? (
            <button
              type="button"
              className="capture-btn-primary"
              disabled={!interactive || blocked || busyLocked}
              onClick={() => onRequestAttachDriver(candidate)}
            >
              <PlugZap size={13} aria-hidden="true" />
              {busy ? '正在挂载…' : '一键挂载并连接'}
            </button>
          ) : (
            <button
              type="button"
              className="capture-btn-warning"
              disabled={!interactive || busyLocked}
              onClick={() => onDetachDriver(candidate)}
            >
              <RotateCcw size={13} aria-hidden="true" />
              {busy ? '正在恢复…' : '恢复原驱动'}
            </button>
          ))}

        {isActiveSession ? (
          <button
            type="button"
            className="capture-btn-secondary"
            disabled={!interactive || busy}
            onClick={onStopSession}
          >
            断开会话
          </button>
        ) : (
          <button
            type="button"
            className={!supportsQuarbor || candidate.boundToQuarbor ? 'capture-btn-primary' : 'capture-btn-secondary'}
            disabled={!interactive || blocked || busyLocked}
            onClick={() => onStartSession(candidate)}
          >
            <Plug size={13} aria-hidden="true" />
            {!supportsQuarbor ? '开始采集监听' : candidate.boundToQuarbor ? '连接采集' : '免驱直接监听'}
          </button>
        )}
      </div>
    </div>
  )
}

function CaptureRemovedCard({ entry, showAncestorHint }: { entry: CaptureSnapshotEntry; showAncestorHint: boolean }) {
  const usageRole = formatHidUsageRole(entry.usagePage, entry.usage)
  const ancestorPath =
    showAncestorHint && entry.ancestors.length > 0 ? entry.ancestors.map(a => a.label).join(' / ') : null
  return (
    <div
      role="listitem"
      data-removed-target-id={entry.targetId}
      data-diff="removed"
      className="capture-candidate-card is-removed"
    >
      <div className="capture-candidate-top">
        <div className="capture-candidate-title-row">
          <strong className="capture-candidate-name">{entry.displayName}</strong>
          <span className="capture-diff-badge is-removed">- 已断开</span>
          <span className="capture-tag is-transport">{transportLabel(entry.transport)}</span>
          <span className="capture-tag is-vidpid">{formatVidPid(entry.vid, entry.pid)}</span>
          {usageRole && <span className="capture-tag is-role">{usageRole}</span>}
        </div>
      </div>

      <div className="capture-candidate-meta">
        {ancestorPath && (
          <span className="capture-ancestor-path" title={ancestorPath}>
            {ancestorPath}
          </span>
        )}
        <code className="capture-instance-id" title={entry.instanceId}>
          {entry.instanceId}
        </code>
      </div>
    </div>
  )
}
