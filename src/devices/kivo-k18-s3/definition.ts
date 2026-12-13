import type { DeviceSupportPackage } from '../types.ts'
import { kivoK18S3View } from './view.ts'

export const kivoK18S3SupportPackage: DeviceSupportPackage = {
  kind: 'kivoK18S3',
  name: 'Kivo K18 S3',
  model: 'K18 S3',
  artwork: kivoK18S3View.artworkUrl,
  inputs: kivoK18S3View.buttons,
  remoteView: kivoK18S3View,
  workspaceLayout: 'single-lane',
}
