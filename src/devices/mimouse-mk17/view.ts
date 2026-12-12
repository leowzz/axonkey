import { createDescriptorView } from '../shared/descriptorSvg.ts'

export const mimouseMk17View = createDescriptorView('mimouse-mk17')
export const mimouseMk17Buttons = mimouseMk17View.buttons
export const mimouseMk17ButtonIds = mimouseMk17Buttons.map(button => button.id)
