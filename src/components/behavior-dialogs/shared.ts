import type { ClipboardOverlayAction, TriggerType } from '../../behaviorModel'
import { triggerLabels } from '../../appConfig'
import type { MappingInput } from '../../appTypes'

export function mappingTriggerLabel(button: MappingInput<string>, trigger: TriggerType) {
  return [button.contextLabel, button.triggerLabel ?? triggerLabels[trigger]].filter(Boolean).join(' · ')
}

export type QuickOverlayProfileOption = {
  id: string
  name: string
  quick?: boolean
  promptMode?: boolean
  configuredCount: number
}

export type QuickOverlayEditorContext = {
  currentProfileId: string
  profiles: QuickOverlayProfileOption[]
  onCreateQuickProfile: (name: string) => Promise<string | null> | string | null
  onEditProfile?: (profileId: string) => void
  onPreviewProfile?: (profileId: string, triggerInputId: string) => void
  onPreviewClipboard?: (triggerInputId: string, action: ClipboardOverlayAction) => void
}
