import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { ArrowLeft, PanelRightClose, PanelRightOpen, PlugZap } from 'lucide-react'
import {
  buildPreviewLocalCustomDeviceEntry,
  getLocalCustomDeviceByKind,
  upsertLocalCustomDevice,
} from '../../cloud/deviceModelCatalog'
import { deviceDescriptors } from '../generatedDescriptors'
import { CaptureDeviceList } from './CaptureDeviceList'
import { CaptureLearnPanel, type KeyFilter, type StreamSubTab } from './CaptureLearnPanel'
import { CaptureSafetyBanner } from './CaptureSafetyBanner'
import { CaptureSafetyConfirmDialog, type CaptureSafetyDialogState } from './CaptureSafetyConfirmDialog'
import { CaptureSvgStage } from './CaptureSvgStage'
import { CaptureTemplateBuilder, type RepoSvgPreset, type TemplateBuilderMode } from './CaptureTemplateBuilder'
import { CaptureVerifyAndInstallPanel, type KeyTestRecord, type LiveHitEntry } from './CaptureVerifyAndInstallPanel'
import {
  HID_EVENT_DRAG_MIME,
  PREVIEW_GYRO_NOISE_REPORT_ID,
  accumulatePairedHidEvent,
  accumulateProbeFrame,
  captureArmKey,
  captureAttachDriver,
  captureCompileSvg,
  captureDetachDriver,
  captureInstallLocalDevice,
  captureListBoundDrivers,
  captureListCandidates,
  captureOpenLocalDevicesDir,
  captureParseDraftSvg,
  captureReadLocalDeviceSvg,
  captureSaveExport,
  captureSetLivePreviewSvg,
  captureSetWorkbenchActive,
  captureStartSession,
  captureStopSession,
  clearSvgKeyDefinitions,
  createCaptureSnapshot,
  createHidPairTrackerState,
  createPreviewGyroNoiseFrame,
  createPreviewMockCandidates,
  createPreviewSimulatedKeyFrames,
  detectSampleCollisions,
  getTempCaptureSnapshot,
  isInputDefined,
  isTauriCaptureRuntime,
  listenCaptureEvents,
  nextPendingInputId,
  normalizeHexBytes,
  sanitizeAndExtractSvgStage,
  seedSamplesFromDraft,
  setTempCaptureSnapshot,
  type CaptureCandidate,
  type CaptureDeviceSnapshot,
  type CaptureEventPayload,
  type CaptureMetadataOverrides,
  type CaptureSessionStatus,
  type CapturedKeySample,
  type CompiledCaptureResult,
  type DiscoveredProbeButton,
  type PairedHidEventItem,
  type ParsedCaptureDraft,
  type SanitizedCaptureSvg,
} from './model'
import {
  addDynamicKey,
  buildDynamicDeviceSvg,
  cloneBuiltinSvgAsCustom,
  createDynamicDeviceSpec,
  createUniqueCustomDeviceId,
  generateTemplateSvg,
  removeDynamicKey,
  reorderDynamicKeys,
  updateDynamicKey,
  type DeviceTemplateConfig,
  type DynamicDeviceSpec,
  type TemplateKeyIcon,
} from './templates'
import './DeviceCaptureWorkbench.css'

export type InstalledLocalDeviceHandoff = {
  kind: string
  displayName: string
  quarborTarget: string | null
  discoveredDeviceId: string | null
  filePath: string
}

export type DeviceCaptureWorkbenchProps = {
  native?: boolean
  platform?: 'windows' | 'macos' | 'unsupported'
  editingLocalKind?: string | null
  onBack: () => void
  onDevicesChanged?: () => void
  onInstalledLocalDevice?: (kind: string, handoff?: InstalledLocalDeviceHandoff) => void
  onToast?: (message: string) => void
}

type WorkbenchStep = 1 | 2 | 3 | 4

const REPO_SVG_PRESETS: readonly RepoSvgPreset[] = Object.entries(deviceDescriptors)
  .filter(([slug]) => !slug.startsWith('mouse'))
  .map(([slug, desc]) => ({
    slug,
    label: desc.ariaLabel || slug,
    artworkUrl: desc.artworkUrl,
    inputCount: desc.inputs.length,
  }))

const DEFAULT_TEMPLATE_CONFIG: DeviceTemplateConfig = {
  kind: 'remote',
  variant: 'standard-18',
}

function canonicalHex(value: string): string {
  return normalizeHexBytes(value)?.hex ?? value.trim().toUpperCase()
}

function sampleFromPairedEvent(inputId: string, event: PairedHidEventItem): CapturedKeySample {
  return {
    inputId,
    reportId: event.reportId,
    pressHex: event.pressHex,
    releaseHex: event.releaseHex,
    pressLength: event.pressLength,
    releaseLength: event.releaseLength,
    holdCount: Math.max(1, event.hitCount),
    durationMs: 0,
    sourceDeviceName: event.source.deviceName ?? null,
    sourceInstanceId: event.source.instanceId ?? null,
    sourceVid: event.source.vid ?? null,
    sourcePid: event.source.pid ?? null,
  }
}

function triggerBrowserDownload(filename: string, content: string, mime = 'image/svg+xml;charset=utf-8') {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

function detectPlatform(explicit?: 'windows' | 'macos' | 'unsupported'): 'windows' | 'macos' | 'unsupported' {
  if (explicit) return explicit
  if (typeof navigator !== 'undefined' && /mac/i.test(navigator.userAgent)) return 'macos'
  return 'windows'
}

export function DeviceCaptureWorkbench({
  native,
  platform: explicitPlatform,
  editingLocalKind = null,
  onBack,
  onDevicesChanged,
  onInstalledLocalDevice,
  onToast,
}: DeviceCaptureWorkbenchProps) {
  const nativeRuntime = isTauriCaptureRuntime(native)
  const platform = detectPlatform(explicitPlatform)
  const previewSimulated = !nativeRuntime && platform !== 'macos'

  const [step, setStep] = useState<WorkbenchStep>(1)
  const [treeDrawerOpen, setTreeDrawerOpen] = useState(false)

  // Device discovery & Quarbor driver state
  const [candidates, setCandidates] = useState<CaptureCandidate[]>(() =>
    previewSimulated ? createPreviewMockCandidates() : [],
  )
  const [extraBoundDrivers, setExtraBoundDrivers] = useState<CaptureCandidate[]>([])
  const [baselineSnapshot, setBaselineSnapshot] = useState<CaptureDeviceSnapshot | null>(() => {
    const cached = getTempCaptureSnapshot()
    if (cached) return cached
    return previewSimulated ? createCaptureSnapshot(createPreviewMockCandidates()) : null
  })
  const [includeGatt, setIncludeGatt] = useState(true)
  const [loadingCandidates, setLoadingCandidates] = useState(false)
  const [busyInstanceId, setBusyInstanceId] = useState<string | null>(null)
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null)
  const [sessionStatus, setSessionStatus] = useState<CaptureSessionStatus | null>(null)
  const [safetyDialog, setSafetyDialog] = useState<CaptureSafetyDialogState | null>(null)
  const [sessionInstalledInstances, setSessionInstalledInstances] = useState<string[]>([])

  // Template / SVG draft & metadata state
  const [builderMode, setBuilderMode] = useState<TemplateBuilderMode>('template')
  const [templateConfig, setTemplateConfig] = useState<DeviceTemplateConfig>(DEFAULT_TEMPLATE_CONFIG)
  const [dynamicSpec, setDynamicSpec] = useState<DynamicDeviceSpec | null>(null)
  const [customDeviceId, setCustomDeviceId] = useState<string>(() => createUniqueCustomDeviceId('remote-18'))
  const [metaDisplayName, setMetaDisplayName] = useState('自定义新设备')
  const [metaVendor, setMetaVendor] = useState('Custom')
  const [metaModel, setMetaModel] = useState('Custom Device')
  const [draftSvg, setDraftSvg] = useState<string | null>(null)
  const [svgFileName, setSvgFileName] = useState<string | null>(null)
  const [sanitizedSvg, setSanitizedSvg] = useState<SanitizedCaptureSvg | null>(null)
  const [draft, setDraft] = useState<ParsedCaptureDraft | null>(null)
  const [svgError, setSvgError] = useState('')
  const [loadingPresetSlug, setLoadingPresetSlug] = useState<string | null>(null)

  // Key learning & HID stream state
  const [samples, setSamples] = useState<Map<string, CapturedKeySample>>(() => new Map())
  const [skippedIds, setSkippedIds] = useState<Set<string>>(() => new Set())
  const [armedInputId, setArmedInputId] = useState<string | null>(null)
  const [selectedInputId, setSelectedInputId] = useState<string | null>(null)
  const [autoAdvance, setAutoAdvance] = useState(true)
  const [keyFilter, setKeyFilter] = useState<KeyFilter>('all')
  const [streamTab, setStreamTab] = useState<StreamSubTab>('events')
  const [probeButtons, setProbeButtons] = useState<DiscoveredProbeButton[]>([])
  const [pairedHidEvents, setPairedHidEvents] = useState<PairedHidEventItem[]>([])
  const [draggingHidEventId, setDraggingHidEventId] = useState<string | null>(null)
  const [dropKeyRowId, setDropKeyRowId] = useState<string | null>(null)
  const [streamingReportIds, setStreamingReportIds] = useState<number[]>([])
  const [lastCapturedInputId, setLastCapturedInputId] = useState<string | null>(null)

  // Verification, compilation & installation state
  const [compiled, setCompiled] = useState<CompiledCaptureResult | null>(null)
  const [compiling, setCompiling] = useState(false)
  const [targetStatus, setTargetStatus] = useState<'active' | 'draft'>('active')
  const [livePressedIds, setLivePressedIds] = useState<Set<string>>(() => new Set())
  const [liveReleasedIds, setLiveReleasedIds] = useState<Set<string>>(() => new Set())
  const [lastLiveTransition, setLastLiveTransition] = useState<{ label: string; pressed: boolean } | null>(null)
  const [testRecords, setTestRecords] = useState<Map<string, KeyTestRecord>>(() => new Map())
  const [liveHits, setLiveHits] = useState<LiveHitEntry[]>([])
  const [savingExport, setSavingExport] = useState(false)
  const [installingLocal, setInstallingLocal] = useState(false)
  const [exportedPath, setExportedPath] = useState<string | null>(null)
  const [bannerError, setBannerError] = useState('')

  // Refs for fresh closures in event listeners
  const liveHitCounterRef = useRef(0)
  const autoAdvanceRef = useRef(autoAdvance)
  autoAdvanceRef.current = autoAdvance
  const draftRef = useRef(draft)
  draftRef.current = draft
  const samplesRef = useRef(samples)
  samplesRef.current = samples
  const skippedRef = useRef(skippedIds)
  skippedRef.current = skippedIds
  const stepRef = useRef(step)
  stepRef.current = step
  const armedInputIdRef = useRef(armedInputId)
  armedInputIdRef.current = armedInputId
  const dynamicSpecRef = useRef(dynamicSpec)
  dynamicSpecRef.current = dynamicSpec
  const livePreviewActiveRef = useRef(false)
  const livePressReleaseTimerRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map())
  const activeStep4PressedByReportRef = useRef<Map<number, Set<string>>>(new Map())
  const probeNeutralByReportRef = useRef<Map<number, string>>(new Map())
  const hidPairTrackerRef = useRef(createHidPairTrackerState())
  const pairedHidEventsRef = useRef<PairedHidEventItem[]>([])
  const baselineSnapshotRef = useRef<CaptureDeviceSnapshot | null>(baselineSnapshot)
  baselineSnapshotRef.current = baselineSnapshot
  const latestCandidatesRef = useRef<CaptureCandidate[]>(candidates)
  latestCandidatesRef.current = candidates
  const skipSafeAttachPromptRef = useRef(false)
  const metaUserEditedRef = useRef(false)
  const simFrameSeqRef = useRef(1)
  const simKeySeqRef = useRef(0)
  const simGyroStepRef = useRef(0)
  const draftApplySeqRef = useRef(0)
  const draftSvgRef = useRef(draftSvg)
  draftSvgRef.current = draftSvg
  const mountedRef = useRef(true)
  const unmountAbortRef = useRef<AbortController | null>(null)
  const simLiveTestTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())

  useEffect(() => {
    mountedRef.current = true
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
    unmountAbortRef.current = controller
    return () => {
      mountedRef.current = false
      controller?.abort()
      if (unmountAbortRef.current === controller) unmountAbortRef.current = null
      for (const timer of simLiveTestTimersRef.current) clearTimeout(timer)
      simLiveTestTimersRef.current.clear()
    }
  }, [])

  const selectedCandidate = useMemo(
    () => candidates.find(item => item.targetId === selectedTargetId) ?? candidates[0] ?? null,
    [candidates, selectedTargetId],
  )
  const selectedCandidateRef = useRef(selectedCandidate)
  selectedCandidateRef.current = selectedCandidate

  const boundSafetyCandidates = useMemo(() => {
    const byInstance = new Map<string, CaptureCandidate>()
    for (const item of extraBoundDrivers) {
      if (item.boundToQuarbor || item.recoveryActive) byInstance.set(item.instanceId, item)
    }
    for (const item of candidates) {
      if (item.boundToQuarbor || item.recoveryActive) byInstance.set(item.instanceId, item)
      else byInstance.delete(item.instanceId)
    }
    return [...byInstance.values()]
  }, [candidates, extraBoundDrivers])

  const collisions = useMemo(() => detectSampleCollisions(samples.values()), [samples])
  const collisionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const warning of collisions) {
      ids.add(warning.firstInputId)
      ids.add(warning.secondInputId)
    }
    return ids
  }, [collisions])

  const adaptedInputs = useMemo(
    () => (draft ? draft.inputs.filter(item => isInputDefined(item, samples)) : []),
    [draft, samples],
  )

  const boundLabelsByEventSig = useMemo(() => {
    const map = new Map<string, string[]>()
    if (!draft) return map
    for (const item of draft.inputs) {
      const sample = samples.get(item.id)
      const pressHex = sample?.pressHex ?? item.pressHex
      const reportId = sample?.reportId ?? (pressHex ? (normalizeHexBytes(pressHex)?.bytes[0] ?? null) : null)
      if (!pressHex || reportId === null) continue
      const key = `${reportId}:${canonicalHex(pressHex)}`
      const list = map.get(key) ?? []
      list.push(item.label)
      map.set(key, list)
    }
    return map
  }, [draft, samples])

  const metadataOverrides = useMemo<CaptureMetadataOverrides>(
    () => ({
      deviceId: customDeviceId.trim() || undefined,
      displayName: metaDisplayName.trim() || undefined,
      vendor: metaVendor.trim() || undefined,
      model: metaModel.trim() || undefined,
      preventBuiltinOverride: !editingLocalKind,
    }),
    [customDeviceId, metaDisplayName, metaVendor, metaModel, editingLocalKind],
  )

  const clearLiveTestTimers = useCallback(() => {
    for (const timer of livePressReleaseTimerRef.current.values()) clearTimeout(timer)
    livePressReleaseTimerRef.current.clear()
    activeStep4PressedByReportRef.current.clear()
  }, [])

  const applyDraftSvg = useCallback(
    async (
      svgText: string,
      fileName: string,
      options?: {
        preserveSamples?: boolean
        syncMetadata?: boolean
        keepDynamicSpec?: boolean
        preserveSelection?: boolean
      },
    ): Promise<boolean> => {
      const seq = ++draftApplySeqRef.current
      setSvgError('')
      setBannerError('')
      try {
        const stage = sanitizeAndExtractSvgStage(svgText)
        const parsed = await captureParseDraftSvg(svgText, nativeRuntime)
        if (!mountedRef.current || seq !== draftApplySeqRef.current) return false
        draftSvgRef.current = svgText
        setDraftSvg(svgText)
        setSvgFileName(fileName)
        setSanitizedSvg(stage)
        setDraft(parsed)
        setCompiled(null)
        setExportedPath(null)
        if (!options?.keepDynamicSpec) setDynamicSpec(null)
        if (!options?.preserveSamples) {
          setSamples(seedSamplesFromDraft(parsed))
          setSkippedIds(new Set())
        }
        if (options?.syncMetadata) {
          setCustomDeviceId(parsed.deviceId)
          setMetaDisplayName(parsed.displayName || parsed.deviceId)
          setMetaVendor(parsed.vendor ?? 'Custom')
          setMetaModel(parsed.model ?? parsed.displayName ?? parsed.deviceId)
        }
        if (!options?.preserveSelection) {
          const firstPending =
            parsed.inputs.find(item => item.binding === 'pending')?.id ?? parsed.inputs[0]?.id ?? null
          setSelectedInputId(firstPending)
          setArmedInputId(null)
        }
        return true
      } catch (error) {
        if (!mountedRef.current || seq !== draftApplySeqRef.current) return false
        setSvgError(error instanceof Error ? error.message : String(error))
        return false
      }
    },
    [nativeRuntime],
  )

  const applyGeneratedTemplate = useCallback(
    (
      config: DeviceTemplateConfig,
      meta: { deviceId: string; displayName: string; vendor: string; model: string },
      preserveSamples = false,
    ) => {
      const generated = generateTemplateSvg(config, {
        deviceId: meta.deviceId,
        displayName: meta.displayName,
        vendor: meta.vendor,
        model: meta.model,
      })
      void applyDraftSvg(generated.svgContent, `${generated.deviceId}.svg`, {
        preserveSamples,
        preserveSelection: preserveSamples,
        syncMetadata: false,
      })
    },
    [applyDraftSvg],
  )

  const refreshCandidates = useCallback(
    async (withGatt?: boolean) => {
      const effectiveGatt = withGatt ?? includeGatt
      if (!nativeRuntime) {
        if (previewSimulated) {
          setCandidates(prev => (prev.length > 0 ? prev : createPreviewMockCandidates()))
        }
        return
      }
      setLoadingCandidates(true)
      setBannerError('')
      try {
        const [list, boundList] = await Promise.all([
          captureListCandidates({ includeGatt: effectiveGatt, native: nativeRuntime }),
          captureListBoundDrivers(nativeRuntime).catch(() => []),
        ])
        if (!mountedRef.current) return
        setCandidates(list)
        setExtraBoundDrivers(boundList)
        if (!baselineSnapshotRef.current) {
          const seeded = setTempCaptureSnapshot(list)
          baselineSnapshotRef.current = seeded
          setBaselineSnapshot(seeded)
        }
        setSelectedTargetId(current => {
          if (current && list.some(item => item.targetId === current)) return current
          const bound = list.find(item => item.boundToQuarbor)
          return bound?.targetId ?? list[0]?.targetId ?? null
        })
      } catch (error) {
        if (!mountedRef.current) return
        setBannerError(error instanceof Error ? error.message : String(error))
      } finally {
        if (mountedRef.current) setLoadingCandidates(false)
      }
    },
    [includeGatt, nativeRuntime, previewSimulated],
  )

  // Pause managed runtime while workbench is active, refresh candidates, and handle editingLocalKind
  useEffect(() => {
    let cancelled = false
    void captureSetWorkbenchActive(true, nativeRuntime).catch(() => {})
    void refreshCandidates(true)

    if (editingLocalKind) {
      void (async () => {
        try {
          const existingSvg = nativeRuntime
            ? (await captureReadLocalDeviceSvg(editingLocalKind, true)).svg
            : (getLocalCustomDeviceByKind(editingLocalKind)?.svg ?? null)
          if (cancelled || !mountedRef.current) return
          if (existingSvg) {
            metaUserEditedRef.current = true
            setBuilderMode('import')
            const applied = await applyDraftSvg(existingSvg, `${editingLocalKind}.svg`, { syncMetadata: true })
            if (cancelled || !mountedRef.current || !applied) return
            setStep(3)
          }
        } catch (error) {
          if (cancelled || !mountedRef.current) return
          setBannerError(error instanceof Error ? error.message : String(error))
        }
      })()
    } else {
      applyGeneratedTemplate(DEFAULT_TEMPLATE_CONFIG, {
        deviceId: customDeviceId,
        displayName: metaDisplayName,
        vendor: metaVendor,
        model: metaModel,
      })
    }

    return () => {
      cancelled = true
      clearLiveTestTimers()
      if (latestCandidatesRef.current.length > 0) {
        setTempCaptureSnapshot(latestCandidatesRef.current)
      }
      void captureSetLivePreviewSvg(null, nativeRuntime).catch(() => {})
      void captureStopSession(nativeRuntime).catch(() => {})
      void captureSetWorkbenchActive(false, nativeRuntime).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativeRuntime, editingLocalKind])

  // Auto-prefill device metadata from selected candidate GATT/USB info until user edits manually
  useEffect(() => {
    if (!selectedCandidate || metaUserEditedRef.current || editingLocalKind) return
    const nextDisplay = selectedCandidate.displayName.trim() || '自定义新设备'
    const nextVendor = selectedCandidate.gattInfo?.manufacturer?.trim() || 'Custom'
    const nextModel = selectedCandidate.gattInfo?.modelNumber?.trim() || nextDisplay
    setMetaDisplayName(nextDisplay)
    setMetaVendor(nextVendor)
    setMetaModel(nextModel)
  }, [selectedCandidate, editingLocalKind])

  const armKey = useCallback(
    async (inputId: string | null) => {
      setArmedInputId(inputId)
      if (inputId) setSelectedInputId(inputId)
      await captureArmKey(inputId, nativeRuntime).catch(() => {})
    },
    [nativeRuntime],
  )

  const recordStep4KeyTransition = useCallback((inputId: string, pressed: boolean, reportId: number, hex: string) => {
    const label = draftRef.current?.inputs.find(item => item.id === inputId)?.label ?? inputId
    setLastLiveTransition({ label, pressed })
    setLivePressedIds(prev => {
      const next = new Set(prev)
      if (pressed) next.add(inputId)
      else next.delete(inputId)
      return next
    })
    if (!pressed) {
      setLiveReleasedIds(prev => new Set(prev).add(inputId))
      const existingTimer = livePressReleaseTimerRef.current.get(inputId)
      if (existingTimer) clearTimeout(existingTimer)
      const timer = setTimeout(() => {
        livePressReleaseTimerRef.current.delete(inputId)
        setLiveReleasedIds(prev => {
          if (!prev.has(inputId)) return prev
          const next = new Set(prev)
          next.delete(inputId)
          return next
        })
      }, 700)
      livePressReleaseTimerRef.current.set(inputId, timer)
    } else {
      setLiveReleasedIds(prev => {
        if (!prev.has(inputId)) return prev
        const next = new Set(prev)
        next.delete(inputId)
        return next
      })
    }

    setTestRecords(prev => {
      const next = new Map(prev)
      const current = next.get(inputId) ?? {
        pressedNow: false,
        verifiedPress: false,
        verifiedRelease: false,
        lastHex: null,
      }
      next.set(inputId, {
        pressedNow: pressed,
        verifiedPress: current.verifiedPress || pressed,
        verifiedRelease: current.verifiedRelease || !pressed,
        lastHex: hex,
      })
      return next
    })

    liveHitCounterRef.current += 1
    setLiveHits(prev => [
      { id: liveHitCounterRef.current, inputId, label, pressed, reportId, hex },
      ...prev.slice(0, 29),
    ])
  }, [])

  const handleKeyCaptured = useCallback(
    (sample: CapturedKeySample) => {
      const nextSamples = new Map(samplesRef.current)
      nextSamples.set(sample.inputId, sample)
      samplesRef.current = nextSamples
      setSamples(nextSamples)
      setSkippedIds(prev => {
        if (!prev.has(sample.inputId)) return prev
        const next = new Set(prev)
        next.delete(sample.inputId)
        return next
      })
      setCompiled(null)
      setLastCapturedInputId(sample.inputId)
      const currentDraft = draftRef.current
      if (autoAdvanceRef.current && currentDraft) {
        const nextPending = nextPendingInputId(currentDraft.inputs, nextSamples, sample.inputId, skippedRef.current)
        void armKey(nextPending)
      } else {
        void armKey(null)
      }
    },
    [armKey],
  )

  const handleDynamicAutoLearnEvent = useCallback(
    (event: PairedHidEventItem) => {
      const currentSpec = dynamicSpecRef.current
      if (!currentSpec || stepRef.current !== 3 || armedInputIdRef.current !== null) return
      const normalizedPress = canonicalHex(event.pressHex)
      for (const [existingId, existingSample] of samplesRef.current.entries()) {
        if (existingSample.reportId === event.reportId && canonicalHex(existingSample.pressHex) === normalizedPress) {
          setSelectedInputId(existingId)
          setLastCapturedInputId(existingId)
          return
        }
      }
      const { spec: nextSpec, added } = addDynamicKey(currentSpec)
      const built = buildDynamicDeviceSvg(nextSpec)
      dynamicSpecRef.current = nextSpec
      setDynamicSpec(nextSpec)
      const sample = sampleFromPairedEvent(added.id, event)
      const nextSamples = new Map(samplesRef.current)
      nextSamples.set(added.id, sample)
      samplesRef.current = nextSamples
      setSamples(nextSamples)
      setLastCapturedInputId(added.id)
      void applyDraftSvg(built.svgContent, `${built.deviceId}.svg`, {
        preserveSamples: true,
        keepDynamicSpec: true,
        preserveSelection: true,
      }).then(applied => {
        if (applied) setSelectedInputId(added.id)
      })
    },
    [applyDraftSvg],
  )

  const handleCapturePayload = useCallback(
    (payload: CaptureEventPayload) => {
      if (payload.kind === 'rawFrame') {
        setProbeButtons(prev => accumulateProbeFrame(prev, probeNeutralByReportRef.current, payload))
        const srcCandidate = selectedCandidateRef.current
        const eventSource = srcCandidate
          ? {
              targetId: srcCandidate.targetId,
              instanceId: srcCandidate.instanceId,
              deviceName: srcCandidate.displayName,
              vid: srcCandidate.vid,
              pid: srcCandidate.pid,
            }
          : undefined
        const prevEvents = pairedHidEventsRef.current
        const nextEvents = accumulatePairedHidEvent(prevEvents, hidPairTrackerRef.current, payload, eventSource)
        if (nextEvents !== prevEvents) {
          pairedHidEventsRef.current = nextEvents
          setPairedHidEvents(nextEvents)
          const newest = nextEvents[0]
          if (
            newest &&
            !newest.isPressed &&
            newest.hasObservedRelease &&
            dynamicSpecRef.current &&
            stepRef.current === 3 &&
            !armedInputIdRef.current
          ) {
            handleDynamicAutoLearnEvent(newest)
          }
        }
        if (payload.isStreamingNoise) {
          setStreamingReportIds(prev => (prev.includes(payload.reportId) ? prev : [...prev, payload.reportId]))
          return
        }
        if (stepRef.current === 4 && !livePreviewActiveRef.current && draftRef.current) {
          const normalized = canonicalHex(payload.hex)
          const matchedIds: string[] = []
          for (const item of draftRef.current.inputs) {
            const sample = samplesRef.current.get(item.id)
            const pressHex = sample?.pressHex ?? item.pressHex
            const reportId = sample?.reportId ?? (pressHex ? (normalizeHexBytes(pressHex)?.bytes[0] ?? null) : null)
            if (!pressHex || reportId !== payload.reportId) continue
            if (canonicalHex(pressHex) === normalized) matchedIds.push(item.id)
          }
          const prevPressed = activeStep4PressedByReportRef.current.get(payload.reportId) ?? new Set<string>()
          const nextPressed = new Set(matchedIds)
          for (const id of nextPressed) {
            if (!prevPressed.has(id)) recordStep4KeyTransition(id, true, payload.reportId, payload.hex)
          }
          for (const id of prevPressed) {
            if (!nextPressed.has(id)) recordStep4KeyTransition(id, false, payload.reportId, payload.hex)
          }
          if (nextPressed.size === 0) activeStep4PressedByReportRef.current.delete(payload.reportId)
          else activeStep4PressedByReportRef.current.set(payload.reportId, nextPressed)
        }
        return
      }
      if (payload.kind === 'status') {
        if (payload.streamingReportIds.length > 0) {
          setStreamingReportIds(prev => {
            const merged = new Set([...prev, ...payload.streamingReportIds])
            return [...merged]
          })
        }
        if (!payload.connected) {
          setSessionStatus(null)
          if (payload.message) onToast?.(payload.message)
        }
        return
      }
      if (payload.kind === 'keyCaptured') {
        handleKeyCaptured(payload.sample)
        return
      }
      if (payload.kind === 'liveHit') {
        if (stepRef.current !== 4) return
        recordStep4KeyTransition(payload.inputId, payload.pressed, payload.reportId, payload.hex)
      }
    },
    [handleDynamicAutoLearnEvent, handleKeyCaptured, onToast, recordStep4KeyTransition],
  )

  useEffect(() => {
    if (!nativeRuntime) return
    let disposed = false
    let unlisten: (() => void) | null = null
    void listenCaptureEvents(payload => {
      if (!disposed) handleCapturePayload(payload)
    }, nativeRuntime).then(fn => {
      if (disposed) fn()
      else unlisten = fn
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [nativeRuntime, handleCapturePayload])

  const compileCurrentDraft = useCallback(
    async (statusOverride?: 'active' | 'draft'): Promise<CompiledCaptureResult | null> => {
      if (!draftSvg || !draft) return null
      setCompiling(true)
      setBannerError('')
      try {
        const effectiveStatus = statusOverride ?? targetStatus
        const result = await captureCompileSvg(
          {
            draftSvg,
            candidate: selectedCandidate,
            samples: [...samples.values()],
            targetStatus: effectiveStatus,
            metadataOverrides,
          },
          nativeRuntime,
        )
        if (!mountedRef.current) return null
        setCompiled(result)
        return result
      } catch (error) {
        if (mountedRef.current) setBannerError(error instanceof Error ? error.message : String(error))
        return null
      } finally {
        if (mountedRef.current) setCompiling(false)
      }
    },
    [draft, draftSvg, metadataOverrides, nativeRuntime, samples, selectedCandidate, targetStatus],
  )

  useEffect(() => {
    if (step !== 4) {
      livePreviewActiveRef.current = false
      clearLiveTestTimers()
      setLivePressedIds(new Set())
      setLiveReleasedIds(new Set())
      setLastLiveTransition(null)
      if (nativeRuntime) void captureSetLivePreviewSvg(null, nativeRuntime).catch(() => {})
      return
    }
    if (!draftSvg || !draft) return
    let cancelled = false
    void compileCurrentDraft().then(async result => {
      if (cancelled || !result) return
      if (nativeRuntime) {
        const active = await captureSetLivePreviewSvg(result.svgContent, nativeRuntime).catch(() => false)
        if (!cancelled) livePreviewActiveRef.current = active
      }
    })
    return () => {
      cancelled = true
    }
  }, [step, targetStatus, draftSvg, draft, nativeRuntime, compileCurrentDraft, clearLiveTestTimers])

  useEffect(() => {
    if (step !== 3 && armedInputId !== null) {
      void armKey(null)
    }
  }, [step, armedInputId, armKey])

  const startSessionForCandidate = useCallback(
    async (candidate: CaptureCandidate, passthroughStandardKeys = false, advanceStep = true) => {
      setBannerError('')
      setSelectedTargetId(candidate.targetId)
      if (!nativeRuntime) {
        if (!previewSimulated) return false
        setSessionStatus({
          active: true,
          targetId: candidate.targetId,
          instanceId: candidate.instanceId,
          transportMode: 'preview-simulator',
          driverVersion: 'sim-1.0',
          supportsKeysend: true,
          supportsResetInput: true,
          frameCount: 0,
          streamingReportIds: [],
        })
        if (advanceStep) setStep(editingLocalKind ? 3 : 2)
        return true
      }
      setBusyInstanceId(candidate.instanceId)
      try {
        const status = await captureStartSession(
          {
            targetId: candidate.targetId,
            instanceId: candidate.instanceId,
            passthroughStandardKeys,
          },
          nativeRuntime,
        )
        if (!mountedRef.current) return false
        setSessionStatus(status)
        setStreamingReportIds(status.streamingReportIds)
        if (advanceStep) setStep(editingLocalKind ? 3 : 2)
        return true
      } catch (error) {
        if (mountedRef.current) setBannerError(error instanceof Error ? error.message : String(error))
        return false
      } finally {
        if (mountedRef.current) setBusyInstanceId(null)
      }
    },
    [editingLocalKind, nativeRuntime, previewSimulated],
  )

  const performAttachAndConnect = useCallback(
    async (candidate: CaptureCandidate, allowCaution: boolean, passthroughStandardKeys: boolean) => {
      setBannerError('')
      if (!nativeRuntime) {
        if (!previewSimulated) return
        const updated: CaptureCandidate = { ...candidate, boundToQuarbor: true }
        setCandidates(prev => prev.map(item => (item.instanceId === candidate.instanceId ? updated : item)))
        setSessionInstalledInstances(prev =>
          prev.includes(candidate.instanceId) ? prev : [...prev, candidate.instanceId],
        )
        onToast?.(`（预览模式）已模拟挂载 ${candidate.displayName}`)
        if (allowCaution) {
          await startSessionForCandidate(updated, passthroughStandardKeys, false)
          setSafetyDialog({ mode: 'caution-keepalive', candidate: updated })
        } else {
          await startSessionForCandidate(updated, passthroughStandardKeys, true)
        }
        return
      }
      setBusyInstanceId(candidate.instanceId)
      try {
        const result = await captureAttachDriver(candidate.instanceId, allowCaution, nativeRuntime)
        if (!mountedRef.current) return
        if (result.cancelledByUser) {
          onToast?.('已取消管理员授权，设备驱动保持原状')
          return
        }
        if (!result.ok) {
          setBannerError(result.message || '挂载 Quarbor 驱动失败')
          return
        }
        setSessionInstalledInstances(prev =>
          prev.includes(candidate.instanceId) ? prev : [...prev, candidate.instanceId],
        )
        await refreshCandidates(includeGatt)
        if (!mountedRef.current) return
        const updated: CaptureCandidate = { ...candidate, boundToQuarbor: true }
        if (allowCaution) {
          await startSessionForCandidate(updated, passthroughStandardKeys, false)
          if (mountedRef.current) setSafetyDialog({ mode: 'caution-keepalive', candidate: updated })
        } else {
          await startSessionForCandidate(updated, passthroughStandardKeys, true)
        }
      } catch (error) {
        if (mountedRef.current) setBannerError(error instanceof Error ? error.message : String(error))
      } finally {
        if (mountedRef.current) setBusyInstanceId(null)
      }
    },
    [includeGatt, nativeRuntime, onToast, previewSimulated, refreshCandidates, startSessionForCandidate],
  )

  const handleDetachDriver = useCallback(
    async (candidate: CaptureCandidate) => {
      setBannerError('')
      if (!nativeRuntime) {
        if (!previewSimulated) return
        if (sessionStatus?.instanceId === candidate.instanceId) setSessionStatus(null)
        setCandidates(prev =>
          prev.map(item =>
            item.instanceId === candidate.instanceId ? { ...item, boundToQuarbor: false, recoveryActive: false } : item,
          ),
        )
        setSessionInstalledInstances(prev => prev.filter(id => id !== candidate.instanceId))
        onToast?.(`（预览模式）已恢复 ${candidate.displayName} 的原生驱动`)
        return
      }
      setBusyInstanceId(candidate.instanceId)
      try {
        if (sessionStatus?.instanceId === candidate.instanceId) {
          await captureStopSession(nativeRuntime).catch(() => {})
          if (!mountedRef.current) return
          setSessionStatus(null)
        }
        const result = await captureDetachDriver(candidate.instanceId, nativeRuntime)
        if (!mountedRef.current) return
        if (result.cancelledByUser) {
          onToast?.('已取消管理员授权，驱动保持原状')
          return
        }
        if (!result.ok) {
          setBannerError(result.message || '恢复原生驱动失败')
          return
        }
        setSessionInstalledInstances(prev => prev.filter(id => id !== candidate.instanceId))
        await refreshCandidates(includeGatt)
        if (!mountedRef.current) return
        onToast?.(`已恢复 ${candidate.displayName} 的系统原生驱动`)
      } catch (error) {
        if (mountedRef.current) setBannerError(error instanceof Error ? error.message : String(error))
      } finally {
        if (mountedRef.current) setBusyInstanceId(null)
      }
    },
    [includeGatt, nativeRuntime, onToast, previewSimulated, refreshCandidates, sessionStatus],
  )

  const handleRequestAttachDriver = useCallback(
    (candidate: CaptureCandidate) => {
      if (candidate.safetyTier === 'blocked') return
      if (candidate.safetyTier === 'caution') {
        setSafetyDialog({ mode: 'caution-pre-attach', candidate })
        return
      }
      if (!skipSafeAttachPromptRef.current) {
        setSafetyDialog({ mode: 'safe-pre-attach', candidate })
        return
      }
      void performAttachAndConnect(candidate, false, false)
    },
    [performAttachAndConnect],
  )

  const handleBackRequest = useCallback(() => {
    const dirty = candidates.filter(
      item => sessionInstalledInstances.includes(item.instanceId) && item.boundToQuarbor && !item.registeredKind,
    )
    if (dirty.length > 0) {
      setSafetyDialog({ mode: 'exit-cleanup', candidates: dirty })
      return
    }
    onBack()
  }, [candidates, onBack, sessionInstalledInstances])

  // Step 2: Template / Dynamic / Import handlers
  const handleBuilderModeChange = (nextMode: TemplateBuilderMode) => {
    setBuilderMode(nextMode)
    if (nextMode === 'template') {
      applyGeneratedTemplate(templateConfig, {
        deviceId: customDeviceId,
        displayName: metaDisplayName,
        vendor: metaVendor,
        model: metaModel,
      })
    } else if (nextMode === 'dynamic') {
      const spec =
        dynamicSpec ??
        createDynamicDeviceSpec({
          deviceId: customDeviceId,
          displayName: metaDisplayName,
          vendor: metaVendor,
          model: metaModel,
        })
      setDynamicSpec(spec)
      const built = buildDynamicDeviceSvg(spec)
      void applyDraftSvg(built.svgContent, `${built.deviceId}.svg`, {
        preserveSamples: Boolean(dynamicSpec),
        keepDynamicSpec: true,
      })
    }
  }

  const handleTemplateConfigChange = (nextConfig: DeviceTemplateConfig) => {
    setTemplateConfig(nextConfig)
    const nextId =
      nextConfig.kind !== templateConfig.kind && !editingLocalKind
        ? createUniqueCustomDeviceId(nextConfig.kind)
        : customDeviceId
    if (nextId !== customDeviceId) setCustomDeviceId(nextId)
    applyGeneratedTemplate(nextConfig, {
      deviceId: nextId,
      displayName: metaDisplayName,
      vendor: metaVendor,
      model: metaModel,
    })
  }

  const handleMetadataChange = (patch: { displayName?: string; vendor?: string; model?: string }) => {
    metaUserEditedRef.current = true
    const nextDisplay = patch.displayName ?? metaDisplayName
    const nextVendor = patch.vendor ?? metaVendor
    const nextModel = patch.model ?? metaModel
    if (patch.displayName !== undefined) setMetaDisplayName(patch.displayName)
    if (patch.vendor !== undefined) setMetaVendor(patch.vendor)
    if (patch.model !== undefined) setMetaModel(patch.model)
    if (builderMode === 'template') {
      applyGeneratedTemplate(
        templateConfig,
        { deviceId: customDeviceId, displayName: nextDisplay, vendor: nextVendor, model: nextModel },
        true,
      )
    } else if (builderMode === 'dynamic' && dynamicSpec) {
      const updated: DynamicDeviceSpec = {
        ...dynamicSpec,
        displayName: nextDisplay,
        vendor: nextVendor,
        model: nextModel,
      }
      setDynamicSpec(updated)
      const built = buildDynamicDeviceSvg(updated)
      void applyDraftSvg(built.svgContent, `${built.deviceId}.svg`, {
        preserveSamples: true,
        keepDynamicSpec: true,
        preserveSelection: true,
      })
    }
  }

  const handleCloneRepoPreset = async (preset: RepoSvgPreset) => {
    setLoadingPresetSlug(preset.slug)
    setSvgError('')
    try {
      const signal = unmountAbortRef.current?.signal
      const response = await fetch(preset.artworkUrl, signal ? { signal } : undefined)
      if (!mountedRef.current) return
      if (!response.ok) throw new Error(`加载内置图稿失败 (${response.status})`)
      const sourceSvg = await response.text()
      if (!mountedRef.current) return
      const cloned = cloneBuiltinSvgAsCustom(sourceSvg, {
        displayName: metaUserEditedRef.current ? metaDisplayName : undefined,
        vendor: metaUserEditedRef.current ? metaVendor : undefined,
        model: metaUserEditedRef.current ? metaModel : undefined,
      })
      setBuilderMode('import')
      setCustomDeviceId(cloned.deviceId)
      setMetaDisplayName(cloned.displayName)
      setMetaVendor(cloned.vendor)
      setMetaModel(cloned.model)
      const applied = await applyDraftSvg(cloned.svgContent, `${cloned.deviceId}.svg`, { syncMetadata: false })
      if (!mountedRef.current || !applied) return
      onToast?.(`已安全克隆「${preset.label}」外形，不会覆盖内置型号`)
    } catch (error) {
      if (!mountedRef.current || (error instanceof Error && error.name === 'AbortError')) return
      setSvgError(error instanceof Error ? error.message : String(error))
    } finally {
      if (mountedRef.current) setLoadingPresetSlug(null)
    }
  }

  // Dynamic key editing in Step 3
  const syncDynamicSpec = useCallback(
    (nextSpec: DynamicDeviceSpec, nextSelectedId?: string | null) => {
      dynamicSpecRef.current = nextSpec
      setDynamicSpec(nextSpec)
      const built = buildDynamicDeviceSvg(nextSpec)
      void applyDraftSvg(built.svgContent, `${built.deviceId}.svg`, {
        preserveSamples: true,
        keepDynamicSpec: true,
        preserveSelection: true,
      }).then(applied => {
        if (applied && nextSelectedId !== undefined) setSelectedInputId(nextSelectedId)
      })
    },
    [applyDraftSvg],
  )

  const handleAddDynamicKey = () => {
    if (!dynamicSpec) return
    const { spec: nextSpec, added } = addDynamicKey(dynamicSpec)
    syncDynamicSpec(nextSpec, added.id)
    void armKey(added.id)
  }

  const handleUpdateDynamicKey = (keyId: string, patch: { label?: string; icon?: TemplateKeyIcon }) => {
    if (!dynamicSpec) return
    syncDynamicSpec(updateDynamicKey(dynamicSpec, keyId, patch), keyId)
  }

  const handleRemoveDynamicKey = (keyId: string) => {
    if (!dynamicSpec) return
    const nextSamples = new Map(samples)
    nextSamples.delete(keyId)
    setSamples(nextSamples)
    const nextSpec = removeDynamicKey(dynamicSpec, keyId)
    syncDynamicSpec(nextSpec, nextSpec.keys[0]?.id ?? null)
  }

  const handleReorderDynamicKey = (fromIndex: number, toIndex: number) => {
    if (!dynamicSpec) return
    syncDynamicSpec(reorderDynamicKeys(dynamicSpec, fromIndex, toIndex))
  }

  const handleClearKey = useCallback(
    (inputId: string, options?: { armAfter?: boolean; silent?: boolean }) => {
      const currentSvg = draftSvgRef.current
      if (!currentSvg) return
      const nextSamples = new Map(samplesRef.current)
      nextSamples.delete(inputId)
      samplesRef.current = nextSamples
      setSamples(nextSamples)
      setSkippedIds(prev => {
        if (!prev.has(inputId)) return prev
        const next = new Set(prev)
        next.delete(inputId)
        return next
      })
      const seq = ++draftApplySeqRef.current
      const clearedSvg = clearSvgKeyDefinitions(currentSvg, new Set([inputId]))
      draftSvgRef.current = clearedSvg
      setDraftSvg(clearedSvg)
      void captureParseDraftSvg(clearedSvg, nativeRuntime)
        .then(parsed => {
          if (!mountedRef.current || seq !== draftApplySeqRef.current) return
          setDraft(parsed)
        })
        .catch(() => {})
      setCompiled(null)
      if (options?.armAfter) void armKey(inputId)
      if (!options?.silent) onToast?.('已清空该按键定义')
    },
    [armKey, nativeRuntime, onToast],
  )

  const handleClearAllKeys = useCallback(() => {
    const currentSvg = draftSvgRef.current
    if (!currentSvg) return
    setSamples(new Map())
    samplesRef.current = new Map()
    setSkippedIds(new Set())
    const seq = ++draftApplySeqRef.current
    const clearedSvg = clearSvgKeyDefinitions(currentSvg)
    draftSvgRef.current = clearedSvg
    setDraftSvg(clearedSvg)
    void captureParseDraftSvg(clearedSvg, nativeRuntime)
      .then(parsed => {
        if (!mountedRef.current || seq !== draftApplySeqRef.current) return
        setDraft(parsed)
      })
      .catch(() => {})
    setCompiled(null)
    void armKey(null)
    onToast?.('已清空全部按键定义')
  }, [armKey, nativeRuntime, onToast])

  const handleAssignHidEvent = useCallback(
    (inputId: string, eventId: string) => {
      const event = pairedHidEvents.find(item => item.id === eventId)
      if (!event) return
      handleKeyCaptured(sampleFromPairedEvent(inputId, event))
    },
    [handleKeyCaptured, pairedHidEvents],
  )

  const handleEventDragStart = (event: DragEvent<HTMLElement>, item: PairedHidEventItem) => {
    setDraggingHidEventId(item.id)
    event.dataTransfer?.setData(HID_EVENT_DRAG_MIME, item.id)
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy'
  }

  const handleEventDragEnd = () => {
    setDraggingHidEventId(null)
    setDropKeyRowId(null)
  }

  // Browser preview simulators
  const handleSimulateNewDevice = () => {
    const newId = `preview-usb-new-${candidates.length + 1}`
    const extra: CaptureCandidate = {
      targetId: newId,
      displayName: '新插入的 USB 旋钮盘（预览）',
      transport: 'usb-hid',
      instanceId: `HID\\VID_2E8A&PID_C0${10 + candidates.length}\\7&SIMNEW`,
      vid: 0x2e8a,
      pid: 0xc010 + candidates.length,
      usagePage: 0x0c,
      usage: 0x01,
      boundToQuarbor: false,
      recoveryActive: false,
      registeredKind: null,
      safetyTier: 'safe',
      safetyReason: null,
      gattInfo: null,
      ancestors: [
        { id: 'USB\\ROOT_HUB30\\5&SIM', label: 'USB 根集线器 (USB 3.0)' },
        { id: `USB\\VID_2E8A&PID_C0${10 + candidates.length}\\7&SIMNEW`, label: 'USB 输入设备（新接入）' },
      ],
    }
    setCandidates(prev => [extra, ...prev])
    setSelectedTargetId(newId)
    onToast?.('已模拟插入新 USB 设备，列表已高亮标注「+ 新增」')
  }

  const handleSimulateKeyPress = () => {
    const keyIdx = simKeySeqRef.current
    simKeySeqRef.current += 1
    const { reportId, pressHex, releaseHex } = createPreviewSimulatedKeyFrames(keyIdx)
    const seqPress = simFrameSeqRef.current++
    const seqRelease = simFrameSeqRef.current++
    const pressLen = pressHex.split(' ').length
    const releaseLen = releaseHex.split(' ').length

    if (armedInputIdRef.current) {
      const targetId = armedInputIdRef.current
      handleCapturePayload({ kind: 'rawFrame', sequence: seqPress, reportId, hex: pressHex, isStreamingNoise: false })
      handleCapturePayload({
        kind: 'rawFrame',
        sequence: seqRelease,
        reportId,
        hex: releaseHex,
        isStreamingNoise: false,
      })
      handleKeyCaptured({
        inputId: targetId,
        reportId,
        pressHex,
        releaseHex,
        pressLength: pressLen,
        releaseLength: releaseLen,
        holdCount: 1,
        durationMs: 76,
        sourceDeviceName: selectedCandidateRef.current?.displayName ?? null,
      })
      return
    }
    handleCapturePayload({ kind: 'rawFrame', sequence: seqPress, reportId, hex: pressHex, isStreamingNoise: false })
    handleCapturePayload({ kind: 'rawFrame', sequence: seqRelease, reportId, hex: releaseHex, isStreamingNoise: false })
  }

  const handleSimulateGyroNoise = () => {
    simGyroStepRef.current += 1
    const frame = createPreviewGyroNoiseFrame(simGyroStepRef.current)
    handleCapturePayload({
      kind: 'rawFrame',
      sequence: simFrameSeqRef.current++,
      reportId: frame.reportId,
      hex: frame.hex,
      isStreamingNoise: true,
    })
    setStreamingReportIds(prev =>
      prev.includes(PREVIEW_GYRO_NOISE_REPORT_ID) ? prev : [...prev, PREVIEW_GYRO_NOISE_REPORT_ID],
    )
  }

  const handleSimulateLiveTestKey = (inputId: string) => {
    const sample = samples.get(inputId)
    const reportId = sample?.reportId ?? 0x01
    const pressHex = sample?.pressHex ?? '01 00 00 A1 00 00'
    const releaseHex = sample?.releaseHex ?? '01 00 00 00 00 00'
    recordStep4KeyTransition(inputId, true, reportId, pressHex)
    const timer = setTimeout(() => {
      simLiveTestTimersRef.current.delete(timer)
      if (!mountedRef.current) return
      recordStep4KeyTransition(inputId, false, reportId, releaseHex)
    }, 180)
    simLiveTestTimersRef.current.add(timer)
  }

  // Step 4: Save & install immediately + export
  const handleInstallLocalAndUse = async () => {
    if (!draftSvg || !draft) return
    setInstallingLocal(true)
    setBannerError('')
    try {
      const activeCompiled = compiled && targetStatus === 'active' ? compiled : await compileCurrentDraft('active')
      if (!activeCompiled) return

      let kind: string
      let displayName: string
      let filePath: string
      let discoveredDeviceId: string | null = null

      if (nativeRuntime) {
        const installed = await captureInstallLocalDevice(
          {
            svgContent: activeCompiled.svgContent,
            markdownContent: activeCompiled.markdownSummary,
          },
          true,
        )
        upsertLocalCustomDevice(installed)
        kind = installed.kind
        displayName = installed.name
        filePath = installed.filePath
        discoveredDeviceId = installed.discoveredDeviceId ?? null
        await captureSetLivePreviewSvg(null, true).catch(() => {})
        await captureStopSession(true).catch(() => {})
        await captureSetWorkbenchActive(false, true).catch(() => {})
      } else {
        const entry = buildPreviewLocalCustomDeviceEntry(activeCompiled.svgContent)
        const storage = typeof window !== 'undefined' && 'localStorage' in window ? window.localStorage : undefined
        upsertLocalCustomDevice(entry, storage)
        kind = entry.kind
        displayName = entry.name
        filePath = entry.filePath
      }

      if (!mountedRef.current) return
      if (selectedCandidate?.instanceId) {
        setSessionInstalledInstances(prev => prev.filter(id => id !== selectedCandidate.instanceId))
      }
      setSessionStatus(null)
      onDevicesChanged?.()
      onToast?.(`已保存「${displayName}」并立即启用`)
      const handoff: InstalledLocalDeviceHandoff = {
        kind,
        displayName,
        quarborTarget: selectedCandidate?.boundToQuarbor ? selectedCandidate.instanceId : null,
        discoveredDeviceId,
        filePath,
      }
      if (onInstalledLocalDevice) {
        onInstalledLocalDevice(kind, handoff)
      } else {
        onBack()
      }
    } catch (error) {
      if (mountedRef.current) setBannerError(error instanceof Error ? error.message : String(error))
    } finally {
      if (mountedRef.current) setInstallingLocal(false)
    }
  }

  const handleSaveExport = async () => {
    const result = compiled ?? (await compileCurrentDraft())
    if (!mountedRef.current || !result || !draft) return
    setSavingExport(true)
    setBannerError('')
    try {
      const slug = (metadataOverrides.deviceId || draft.deviceId).replace(/[^a-zA-Z0-9._-]+/g, '-')
      if (!nativeRuntime) {
        triggerBrowserDownload(`${slug}.svg`, result.svgContent, 'image/svg+xml;charset=utf-8')
        triggerBrowserDownload(`${slug}.md`, result.markdownSummary, 'text/markdown;charset=utf-8')
        setExportedPath(`${slug}.svg`)
        onToast?.('已下载 SVG 与采集记录 Markdown')
        return
      }
      const savedPath = await captureSaveExport(
        {
          defaultSvgFilename: `${slug}.svg`,
          svgContent: result.svgContent,
          defaultMarkdownFilename: `${slug}.md`,
          markdownContent: result.markdownSummary,
        },
        true,
      )
      if (!mountedRef.current || !savedPath) return
      setExportedPath(savedPath)
      onToast?.('已保存 SVG 与采集记录')
    } catch (error) {
      if (mountedRef.current) setBannerError(error instanceof Error ? error.message : String(error))
    } finally {
      if (mountedRef.current) setSavingExport(false)
    }
  }

  const handleOpenLocalDir = async () => {
    try {
      const dir = await captureOpenLocalDevicesDir(null, nativeRuntime)
      if (mountedRef.current && dir) onToast?.(`已打开本机目录：${dir}`)
    } catch (error) {
      if (mountedRef.current) setBannerError(error instanceof Error ? error.message : String(error))
    }
  }

  const handleExportRawProbeJson = () => {
    const slug = (metadataOverrides.deviceId || draft?.deviceId || 'device').replace(/[^a-zA-Z0-9._-]+/g, '-')
    const payload = JSON.stringify(
      {
        deviceId: metadataOverrides.deviceId || draft?.deviceId || null,
        candidate: selectedCandidate,
        streamingReportIds,
        events: pairedHidEvents,
      },
      null,
      2,
    )
    triggerBrowserDownload(`${slug}.capture.json`, payload, 'application/json;charset=utf-8')
  }

  const showSvgStage = step !== 1
  const isThreeCol = step === 3

  return (
    <div className="capture-workbench" aria-label="适配新设备工作台">
      <header className="capture-workbench-header">
        <div className="capture-header-left">
          <button type="button" className="capture-back-btn" aria-label="返回我的设备" onClick={handleBackRequest}>
            <ArrowLeft size={15} aria-hidden="true" />
            返回
          </button>
          <h1 className="capture-workbench-title">
            {editingLocalKind ? `编辑设备 · ${metaDisplayName}` : '适配新设备'}
          </h1>
          {!nativeRuntime && <span className="capture-preview-chip">浏览器预览模式</span>}
        </div>

        <nav className="capture-stepper" aria-label="适配步骤">
          {(
            [
              { id: 1 as const, label: '1. 发现与接入' },
              { id: 2 as const, label: '2. 外观与键位' },
              { id: 3 as const, label: '3. 学习按键' },
              { id: 4 as const, label: '4. 试按并启用' },
            ] as const
          ).map(item => (
            <button
              key={item.id}
              type="button"
              className={`capture-step-tab${step === item.id ? ' is-active' : ''}${step > item.id ? ' is-done' : ''}`}
              aria-current={step === item.id ? 'step' : undefined}
              onClick={() => setStep(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="capture-header-right">
          <div className={`capture-header-status${sessionStatus?.active ? ' is-connected' : ''}`}>
            <PlugZap size={13} aria-hidden="true" />
            <span>
              {sessionStatus?.active
                ? `会话已连接 · ${selectedCandidate?.displayName ?? sessionStatus.targetId}`
                : '未连接采集会话'}
            </span>
          </div>
          {step === 3 && (
            <button
              type="button"
              className="capture-tool-button"
              aria-label={treeDrawerOpen ? '收起设备树' : '展开设备树'}
              onClick={() => setTreeDrawerOpen(open => !open)}
            >
              {treeDrawerOpen ? (
                <PanelRightClose size={14} aria-hidden="true" />
              ) : (
                <PanelRightOpen size={14} aria-hidden="true" />
              )}
              设备树
            </button>
          )}
        </div>
      </header>

      <CaptureSafetyBanner
        boundCandidates={boundSafetyCandidates}
        native={nativeRuntime}
        platform={platform}
        busyInstanceId={busyInstanceId}
        onDetachDriver={handleDetachDriver}
        onToast={onToast}
      />

      {bannerError && (
        <div className="capture-global-error" role="alert">
          <span>{bannerError}</span>
          <button type="button" className="capture-btn-ghost" onClick={() => setBannerError('')}>
            关闭
          </button>
        </div>
      )}

      <div
        className={`capture-workbench-grid${!showSvgStage ? ' is-single-col' : ''}${isThreeCol ? ' is-three-col' : ''}${isThreeCol && !treeDrawerOpen ? ' is-drawer-collapsed' : ''}`}
      >
        {showSvgStage && (
          <CaptureSvgStage
            sanitizedSvg={sanitizedSvg}
            draft={draft}
            svgFileName={svgFileName}
            svgError={svgError}
            samples={samples}
            armedInputId={step === 3 ? armedInputId : null}
            selectedInputId={selectedInputId}
            livePressedIds={livePressedIds}
            liveReleasedIds={liveReleasedIds}
            lastLiveTransition={step === 4 ? lastLiveTransition : null}
            collisionIds={collisionIds}
            draggingHidEventId={draggingHidEventId}
            onSelectKey={inputId => {
              setSelectedInputId(inputId)
              if (step === 3) void armKey(inputId)
            }}
            onDropHidEventOnKey={handleAssignHidEvent}
            onLoadSvgText={async (svgText, fileName) => {
              setBuilderMode('import')
              await applyDraftSvg(svgText, fileName, { syncMetadata: true })
            }}
          />
        )}

        <main className="capture-work-panel" aria-label={step === 1 ? '定位新设备与挂载驱动面板' : '设备集成主工作区'}>
          {step === 1 && (
            <div className="capture-step1-shell">
              <CaptureDeviceList
                native={nativeRuntime}
                platform={platform}
                previewSimulated={previewSimulated}
                candidates={candidates}
                baselineSnapshot={baselineSnapshot}
                selectedTargetId={selectedCandidate?.targetId ?? null}
                sessionStatus={sessionStatus}
                loading={loadingCandidates}
                busyInstanceId={busyInstanceId}
                includeGatt={includeGatt}
                defaultViewMode="list"
                onIncludeGattChange={next => {
                  setIncludeGatt(next)
                  void refreshCandidates(next)
                }}
                onRefresh={refreshCandidates}
                onCaptureBaseline={() => {
                  const snap = setTempCaptureSnapshot(candidates)
                  baselineSnapshotRef.current = snap
                  setBaselineSnapshot(snap)
                  onToast?.('已记录当前设备基线，现在请插入设备或按下唤醒键')
                }}
                onSimulateNewDevice={previewSimulated ? handleSimulateNewDevice : undefined}
                onSelectCandidate={item => setSelectedTargetId(item.targetId)}
                onRequestAttachDriver={handleRequestAttachDriver}
                onDetachDriver={candidate => void handleDetachDriver(candidate)}
                onStartSession={candidate => void startSessionForCandidate(candidate, false, true)}
                onStopSession={() => {
                  if (nativeRuntime) void captureStopSession(true).catch(() => {})
                  setSessionStatus(null)
                }}
              />
              <div className="capture-step-footer">
                <span className="capture-step-footer-hint">
                  {sessionStatus?.active
                    ? `已就绪：${selectedCandidate?.displayName ?? sessionStatus.targetId}`
                    : '挂载并连接后会自动进入下一步；也可以先跳过设备连接配置外形。'}
                </span>
                <button type="button" className="capture-btn-primary" onClick={() => setStep(2)}>
                  下一步：外观与键位
                </button>
              </div>
            </div>
          )}

          {step === 2 && (
            <CaptureTemplateBuilder
              mode={builderMode}
              onModeChange={handleBuilderModeChange}
              templateConfig={templateConfig}
              onTemplateConfigChange={handleTemplateConfigChange}
              displayName={metaDisplayName}
              vendor={metaVendor}
              model={metaModel}
              deviceId={customDeviceId}
              onMetadataChange={handleMetadataChange}
              draft={draft}
              svgFileName={svgFileName}
              adaptedCount={adaptedInputs.length}
              totalCount={draft?.inputs.length ?? 0}
              repoPresets={REPO_SVG_PRESETS}
              loadingPresetSlug={loadingPresetSlug}
              onPickLocalSvg={async (svgText, fileName) => {
                setBuilderMode('import')
                await applyDraftSvg(svgText, fileName, { syncMetadata: true })
              }}
              onCloneRepoPreset={handleCloneRepoPreset}
              onClearAllKeys={handleClearAllKeys}
              onStartDynamicLearn={() => {
                handleBuilderModeChange('dynamic')
                setStep(3)
              }}
              onBackStep={() => setStep(1)}
              onNextStep={() => setStep(3)}
            />
          )}

          {step === 3 && (
            <CaptureLearnPanel
              nativeRuntime={nativeRuntime}
              draft={draft}
              sessionStatus={sessionStatus}
              samples={samples}
              skippedIds={skippedIds}
              selectedInputId={selectedInputId}
              armedWaiting={armedInputId !== null}
              autoAdvance={autoAdvance}
              onAutoAdvanceChange={setAutoAdvance}
              keyFilter={keyFilter}
              onKeyFilterChange={setKeyFilter}
              streamTab={streamTab}
              onStreamTabChange={setStreamTab}
              streamingReportIds={streamingReportIds}
              collisions={collisions}
              collisionIds={collisionIds}
              pairedHidEvents={pairedHidEvents}
              rawFrameCount={probeButtons.length}
              boundLabelsByEventSig={boundLabelsByEventSig}
              draggingHidEventId={draggingHidEventId}
              dropKeyRowId={dropKeyRowId}
              onDropKeyRowIdChange={setDropKeyRowId}
              lastCapturedInputId={lastCapturedInputId}
              dynamicSpec={dynamicSpec}
              onAddDynamicKey={dynamicSpec ? handleAddDynamicKey : undefined}
              onUpdateDynamicKey={dynamicSpec ? handleUpdateDynamicKey : undefined}
              onRemoveDynamicKey={dynamicSpec ? handleRemoveDynamicKey : undefined}
              onReorderDynamicKey={dynamicSpec ? handleReorderDynamicKey : undefined}
              onArmKey={id => void armKey(id)}
              onStartSequential={() => {
                if (!draft) return
                const next = nextPendingInputId(draft.inputs, samples, null, skippedIds) ?? draft.inputs[0]?.id ?? null
                if (next) void armKey(next)
              }}
              onSkipCurrentKey={() => {
                const targetId = armedInputId ?? selectedInputId
                if (!targetId || !draft) return
                const nextSkipped = new Set(skippedIds)
                nextSkipped.add(targetId)
                setSkippedIds(nextSkipped)
                const nextPending = nextPendingInputId(draft.inputs, samples, targetId, nextSkipped)
                void armKey(nextPending)
              }}
              onRecaptureCurrentKey={() => {
                const targetId = selectedInputId ?? armedInputId
                if (targetId) handleClearKey(targetId, { armAfter: true, silent: true })
              }}
              onClearKey={handleClearKey}
              onClearAllKeys={handleClearAllKeys}
              onAssignHidEvent={handleAssignHidEvent}
              onEventDragStart={handleEventDragStart}
              onEventDragEnd={handleEventDragEnd}
              onExportRawProbeJson={handleExportRawProbeJson}
              onClearStream={() => {
                setProbeButtons([])
                pairedHidEventsRef.current = []
                setPairedHidEvents([])
                hidPairTrackerRef.current = createHidPairTrackerState()
              }}
              onSimulateKeyPress={previewSimulated ? handleSimulateKeyPress : undefined}
              onSimulateGyroNoise={previewSimulated ? handleSimulateGyroNoise : undefined}
              onGoToTemplateStep={() => setStep(2)}
              onGoToVerifyStep={() => setStep(4)}
              onOpenDeviceDrawer={() => setTreeDrawerOpen(true)}
            />
          )}

          {step === 4 && (
            <CaptureVerifyAndInstallPanel
              nativeRuntime={nativeRuntime}
              draft={draft}
              adaptedInputs={adaptedInputs}
              samples={samples}
              testRecords={testRecords}
              liveHits={liveHits}
              compiled={compiled}
              compiling={compiling}
              targetStatus={targetStatus}
              onTargetStatusChange={setTargetStatus}
              collisions={collisions}
              installingLocal={installingLocal}
              savingExport={savingExport}
              exportedPath={exportedPath}
              onResetLiveTest={() => {
                setTestRecords(new Map())
                setLiveHits([])
                setLivePressedIds(new Set())
                setLiveReleasedIds(new Set())
                setLastLiveTransition(null)
              }}
              onRecaptureKey={inputId => {
                setStep(3)
                handleClearKey(inputId, { armAfter: true, silent: true })
              }}
              onClearKey={inputId => handleClearKey(inputId)}
              onSimulateLiveTestKey={previewSimulated ? handleSimulateLiveTestKey : undefined}
              onInstallLocalAndUse={() => void handleInstallLocalAndUse()}
              onSaveExport={() => void handleSaveExport()}
              onOpenLocalDir={() => void handleOpenLocalDir()}
              onRecompile={() => void compileCurrentDraft()}
              onBackToLearn={() => setStep(3)}
              onGoToTemplate={() => setStep(2)}
            />
          )}
        </main>

        {isThreeCol && treeDrawerOpen && (
          <aside className="capture-tree-drawer" aria-label="设备树抽屉">
            <CaptureDeviceList
              native={nativeRuntime}
              platform={platform}
              previewSimulated={previewSimulated}
              candidates={candidates}
              baselineSnapshot={baselineSnapshot}
              selectedTargetId={selectedCandidate?.targetId ?? null}
              sessionStatus={sessionStatus}
              loading={loadingCandidates}
              busyInstanceId={busyInstanceId}
              includeGatt={includeGatt}
              defaultViewMode="tree"
              onIncludeGattChange={next => {
                setIncludeGatt(next)
                void refreshCandidates(next)
              }}
              onRefresh={refreshCandidates}
              onSelectCandidate={item => setSelectedTargetId(item.targetId)}
              onRequestAttachDriver={handleRequestAttachDriver}
              onDetachDriver={candidate => void handleDetachDriver(candidate)}
              onStartSession={candidate => void startSessionForCandidate(candidate, false, false)}
              onStopSession={() => {
                if (nativeRuntime) void captureStopSession(true).catch(() => {})
                setSessionStatus(null)
              }}
            />
          </aside>
        )}
      </div>

      {safetyDialog && (
        <CaptureSafetyConfirmDialog
          state={safetyDialog}
          busy={busyInstanceId !== null}
          onCancel={() => setSafetyDialog(null)}
          onConfirmSafeAttach={(candidate, skipFuture) => {
            if (skipFuture) skipSafeAttachPromptRef.current = true
            setSafetyDialog(null)
            void performAttachAndConnect(candidate, false, false)
          }}
          onConfirmPreAttach={(candidate, passthrough) => {
            setSafetyDialog(null)
            void performAttachAndConnect(candidate, true, passthrough)
          }}
          onConfirmKeepAlive={() => {
            setSafetyDialog(null)
            setStep(editingLocalKind ? 3 : 2)
          }}
          onRollbackKeepAlive={candidate => {
            setSafetyDialog(null)
            void handleDetachDriver(candidate)
          }}
          onExitAndRestore={async dirtyCandidates => {
            setSafetyDialog(null)
            for (const item of dirtyCandidates) {
              await handleDetachDriver(item)
            }
            onBack()
          }}
          onExitKeepDriver={() => {
            setSafetyDialog(null)
            onBack()
          }}
        />
      )}
    </div>
  )
}
