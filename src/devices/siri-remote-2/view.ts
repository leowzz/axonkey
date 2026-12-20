import { createDescriptorView, type DescriptorInputId } from '../shared/descriptorSvg.ts'

export type SiriRemote2ButtonId = DescriptorInputId<'siri-remote-2'>
export const siriRemote2View = createDescriptorView('siri-remote-2')
export const siriRemote2Buttons = siriRemote2View.buttons
export const siriRemote2ButtonIds = siriRemote2Buttons.map(button => button.id)
