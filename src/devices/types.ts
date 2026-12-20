import type { CmiotA15RecordingMode, MappingInput, RemoteButton } from '../appTypes'
import type { XiaomiRemoteButtonId } from './xiaomi-remote/view.ts'
import type { CmiotA15RemoteButtonId } from './cmiot-a15-remote/view.ts'
import type { XmBt29RemoteButtonId } from './xm-bt-29-remote/view.ts'
import type { GsR30dRemoteButtonId } from './gs-r30d-remote/view.ts'
import type { ObeRcuR5RemoteButtonId } from './obe-rcu-r5-remote/view.ts'
import type { HisenseRcf3b65RemoteButtonId } from './hisense-rcf3b65-remote/view.ts'
import type { PhicommDb1RRemoteButtonId } from './phicomm-db1-r-remote/view.ts'
import type { OneplusRc001aRemoteButtonId } from './oneplus-rc-001a-remote/view.ts'
import type { SiriRemote2ButtonId } from './siri-remote-2/view.ts'
import type { MouseInputId } from './system-mouse/inputs.ts'

export type RemoteKeyRegion = {
  path: string
  anchor: { x: number; y: number }
  transform?: string
}

export type RemoteView<Id extends string = string> = {
  buttons: readonly (RemoteButton<Id> & { kind: string; threshold: number; releaseThreshold: number })[]
  identities: readonly {
    vendorIds: readonly number[]
    productIds: readonly number[]
    softwareContains: string
    softwareFallback: boolean
    windowsPrefix: string
    informationRequired: boolean
    modelContains: string
    manufacturerContains: string
  }[]
  voice: { engine: string; transport: string; triggerModes: readonly string[] } | null
  usesVendorUsbHid?: boolean
  viewBox: { width: number; height: number }
  keyRegions: Record<string, RemoteKeyRegion>
  artworkUrl: string
  ariaLabel: string
}

export type RemoteButtonId =
  | XiaomiRemoteButtonId
  | CmiotA15RemoteButtonId
  | XmBt29RemoteButtonId
  | GsR30dRemoteButtonId
  | ObeRcuR5RemoteButtonId
  | HisenseRcf3b65RemoteButtonId
  | PhicommDb1RRemoteButtonId
  | OneplusRc001aRemoteButtonId
  | SiriRemote2ButtonId
export type InputId = RemoteButtonId | MouseInputId
export type DeviceId = 'rc003' | 'cmiotA15' | 'mouse'
export type BuiltinDeviceKind =
  | 'xboxBluetooth'
  | 'rc003'
  | 'cmiotA15'
  | 'xmBt29'
  | 'rc313'
  | 'gsR30d'
  | 'obeRcuR5'
  | 'tclRc802a'
  | 'tclRc902n'
  | 'tclRc902v'
  | 'rmfTx800c'
  | 'hisenseRcf3b65'
  | 'phicommDb1R'
  | 'oneplusRc001a'
  | 'siriRemote2'
  | 'kivoK18Lite'
  | 'kivoK18S3'
  | 'g17Touch'
  | 'axonkeyMobile'

export type WorkspaceLayout = 'multi-lane' | 'single-lane'

export type DeviceScreenRegion = {
  label: string
  path: string
}

export type DeviceKind = BuiltinDeviceKind | (string & {})

export type DeviceSupportPackage = {
  kind: DeviceKind
  name: string
  model: string
  artwork: string
  inputs: readonly MappingInput<string>[]
  remoteView?: RemoteView
  workspaceLayout?: WorkspaceLayout
  screenRegion?: DeviceScreenRegion
}

export type DeviceSettingsPageProps = {
  onOpenAudioDriver: () => void
  cmiotA15RecordingMode: CmiotA15RecordingMode
  onCmiotA15RecordingModeChange: (mode: CmiotA15RecordingMode) => void
  showMouseKeyGrid: boolean
  onShowMouseKeyGridChange: (value: boolean) => void
  mouseIgnoreScrollAcceleration: boolean
  onMouseIgnoreScrollAccelerationChange: (value: boolean) => void
  mouseScrollSensitivity: number
  onMouseScrollSensitivityChange: (value: number) => void
  mouseVerticalScrollIntervalMs: number
  onMouseVerticalScrollIntervalMsChange: (ms: number) => void
  mouseHorizontalScrollIntervalMs: number
  onMouseHorizontalScrollIntervalMsChange: (ms: number) => void
  mouseEdgeWidth: number
  onMouseEdgeWidthChange: (value: number) => void
  mouseKeyHoldMs: number
  onMouseKeyHoldMsChange: (ms: number) => void
}

export type DeviceDefinition = {
  id: DeviceId
  name: string
  model: string
  inputIds: readonly InputId[]
  inputKind: 'button' | 'mouse'
  buttons?: readonly RemoteButton[]
  remoteView?: RemoteView
}
