import { describe, expect, it } from 'vitest'
import { chooseTurnModel } from '../src/main/agent/vision'
import type { ModelInfo } from '../src/shared/types'

function model(name: string, ...capabilities: string[]): ModelInfo {
  return { name, capabilities, sizeBytes: 0, parameterSize: '', quantization: '', contextLength: null }
}

const coder = model('coder:7b', 'completion', 'tools')
const seer = model('seer:9b', 'completion', 'tools', 'vision')
const seerTwo = model('seer-two:4b', 'completion', 'tools', 'vision')
const describer = model('describer:4b', 'completion', 'vision')

describe('vision-switch rule', () => {
  it('keeps the selected model when there are no new images', () => {
    expect(chooseTurnModel({ current: 'coder:7b', hasNewImages: false, models: [coder, seer], fallback: 'seer:9b' })).toEqual({
      model: 'coder:7b',
      switched: false,
      canSeeImages: false
    })
  })

  it('keeps the selected model when it can read images itself', () => {
    expect(chooseTurnModel({ current: 'seer:9b', hasNewImages: true, models: [coder, seer], fallback: 'seer-two:4b' })).toEqual({
      model: 'seer:9b',
      switched: false,
      canSeeImages: true
    })
  })

  it('switches to the fallback from Settings when the selected model cannot read images', () => {
    expect(
      chooseTurnModel({ current: 'coder:7b', hasNewImages: true, models: [coder, seer, seerTwo], fallback: 'seer-two:4b' })
    ).toEqual({ model: 'seer-two:4b', switched: true, canSeeImages: true })
  })

  it('picks the first installed model with vision and tools when no fallback is set', () => {
    expect(chooseTurnModel({ current: 'coder:7b', hasNewImages: true, models: [coder, describer, seer, seerTwo], fallback: null })).toEqual({
      model: 'seer:9b',
      switched: true,
      canSeeImages: true
    })
  })

  it('ignores a fallback that is not installed or cannot call tools', () => {
    expect(chooseTurnModel({ current: 'coder:7b', hasNewImages: true, models: [coder, seer], fallback: 'gone:1b' }).model).toBe('seer:9b')
    expect(chooseTurnModel({ current: 'coder:7b', hasNewImages: true, models: [coder, describer, seer], fallback: 'describer:4b' }).model).toBe(
      'seer:9b'
    )
  })

  it('stays on the selected model and reports that images cannot be seen when nothing suitable is installed', () => {
    expect(chooseTurnModel({ current: 'coder:7b', hasNewImages: true, models: [coder, describer], fallback: null })).toEqual({
      model: 'coder:7b',
      switched: false,
      canSeeImages: false
    })
  })
})
