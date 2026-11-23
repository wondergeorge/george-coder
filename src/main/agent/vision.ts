import type { ModelInfo } from '@shared/types'

export interface TurnModelInput {
  /** Model currently running the turn. */
  current: string
  /** True when images were just added to the conversation (by the user or by a screenshot tool). */
  hasNewImages: boolean
  models: ModelInfo[]
  /** The fallback vision model chosen in Settings, if any. */
  fallback: string | null
}

export interface TurnModelDecision {
  model: string
  /** True when the turn moves to a different model so the images can be read. */
  switched: boolean
  /** False when images are present but no usable vision model is installed. */
  canSeeImages: boolean
}

function can(model: ModelInfo | undefined, capability: string): boolean {
  return !!model && model.capabilities.includes(capability)
}

/** A model can take over an agent turn with images only if it both reads images and calls tools. */
export function isVisionAgentModel(model: ModelInfo | undefined): boolean {
  return can(model, 'vision') && can(model, 'tools')
}

/**
 * The vision-switch rule: when new images enter the conversation and the
 * current model cannot read them, continue the turn on a model that can.
 * The Settings fallback is preferred; otherwise the first installed model with
 * both vision and tools is used.
 */
export function chooseTurnModel(input: TurnModelInput): TurnModelDecision {
  const byName = new Map(input.models.map((model) => [model.name, model]))
  const currentSees = can(byName.get(input.current), 'vision')
  if (!input.hasNewImages || currentSees) {
    return { model: input.current, switched: false, canSeeImages: currentSees }
  }
  const preferred = input.fallback ? byName.get(input.fallback) : undefined
  const candidate = isVisionAgentModel(preferred) ? preferred : input.models.find(isVisionAgentModel)
  if (!candidate) return { model: input.current, switched: false, canSeeImages: false }
  return { model: candidate.name, switched: true, canSeeImages: true }
}
