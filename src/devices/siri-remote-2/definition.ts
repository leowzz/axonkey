import type { DeviceSupportPackage } from '../types.ts'
import { siriRemote2View } from './view.ts'

export const siriRemote2SupportPackage: DeviceSupportPackage = {
  kind: 'siriRemote2',
  name: 'Siri Remote 2',
  model: 'A2540 / A2854',
  artwork: siriRemote2View.artworkUrl,
  inputs: siriRemote2View.buttons,
  remoteView: siriRemote2View,
}
