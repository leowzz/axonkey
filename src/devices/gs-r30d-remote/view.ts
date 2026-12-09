import { createDescriptorView, type DescriptorInputId } from '../shared/descriptorSvg.ts'

export type GsR30dRemoteButtonId = DescriptorInputId<'gs-r30d'>
export const gsR30dRemoteView = createDescriptorView('gs-r30d')
export const gsR30dRemoteButtons = gsR30dRemoteView.buttons
export const gsR30dRemoteButtonIds = gsR30dRemoteButtons.map(button => button.id)
