import { createDescriptorView } from '../shared/descriptorSvg.ts'
import type { DeviceSupportPackage } from '../types.ts'

const remoteView = createDescriptorView('google-chromecast')

export const googleChromecastSupportPackage: DeviceSupportPackage = {
  kind: 'googleChromecast',
  name: 'Google Chromecast Voice Remote',
  model: 'G9N9N',
  artwork: remoteView.artworkUrl,
  inputs: remoteView.buttons,
  remoteView,
}
