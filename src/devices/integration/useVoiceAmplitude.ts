import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { idleVoiceBarLevels, nextVoiceAmplitudeBars, type gainLevelTone } from '../../audioGain'

type VoiceAmplitudeState = {
  bars: readonly number[]
  tone: ReturnType<typeof gainLevelTone>
}

const initialRecordingBars = () => idleVoiceBarLevels.map(() => 0)
const IDLE_VOICE_AMPLITUDE: VoiceAmplitudeState = { bars: idleVoiceBarLevels, tone: 'silent' }

function sameAmplitudeState(prev: VoiceAmplitudeState, next: VoiceAmplitudeState): boolean {
  return (
    prev.tone === next.tone &&
    prev.bars.length === next.bars.length &&
    prev.bars.every((value, index) => value === next.bars[index])
  )
}

export function useVoiceAmplitude(enabled: boolean, instanceId: string, recording: boolean, audioGainDb: number) {
  const [live, setLive] = useState<VoiceAmplitudeState>(() => ({ bars: initialRecordingBars(), tone: 'silent' }))
  const gainRef = useRef(audioGainDb)
  gainRef.current = audioGainDb

  useEffect(() => {
    if (!enabled || !recording) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    setLive({ bars: initialRecordingBars(), tone: 'silent' })
    const poll = async () => {
      try {
        const level = await invoke<{ peak: number; rms: number }>('get_audio_level', { instanceId })
        if (!active) return
        setLive(current => {
          const next = nextVoiceAmplitudeBars(current.bars, level?.rms ?? 0, level?.peak ?? 0, gainRef.current)
          return sameAmplitudeState(current, next) ? current : next
        })
        timer = setTimeout(() => void poll(), 80)
      } catch {
        // Non-Tauri browser previews and unit tests omit the native audio level command.
      }
    }
    void poll()
    return () => {
      active = false
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [enabled, instanceId, recording])

  return enabled && recording ? live : IDLE_VOICE_AMPLITUDE
}
