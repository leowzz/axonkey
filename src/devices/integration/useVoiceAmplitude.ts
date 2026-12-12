import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { idleVoiceBarLevels, nextVoiceAmplitudeBars, type gainLevelTone } from '../../audioGain'

type VoiceAmplitudeState = {
  bars: number[]
  tone: ReturnType<typeof gainLevelTone>
}

const initialRecordingBars = () => idleVoiceBarLevels.map(() => 0)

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
        setLive(current => nextVoiceAmplitudeBars(current.bars, level?.rms ?? 0, level?.peak ?? 0, gainRef.current))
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

  return enabled && recording ? live : { bars: idleVoiceBarLevels, tone: 'silent' as const }
}
