import type { DeviceSupportPackage } from '../types.ts'
import { gsR30dRemoteView } from './view.ts'

export const gsR30dSupportPackage: DeviceSupportPackage = {
  kind: 'chinaMobile4bf6ee',
  name: 'GS-R30D',
  model: 'GS-R30D',
  artwork: gsR30dRemoteView.artworkUrl,
  inputs: gsR30dRemoteView.buttons,
  remoteView: gsR30dRemoteView,
}
