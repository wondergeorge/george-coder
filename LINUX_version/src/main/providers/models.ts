import type { ModelInfo, ProviderId } from '@shared/types'

export const API_PROVIDER_IDS = ['openai', 'anthropic', 'deepseek', 'mistral', 'google', 'grok'] as const
export type ApiProviderId = (typeof API_PROVIDER_IDS)[number]

export function isApiProvider(value: string): value is ApiProviderId {
  return (API_PROVIDER_IDS as readonly string[]).includes(value)
}

/** Split a stored model name into who serves it and the name that provider expects. */
export function parseModelRef(ref: string): { provider: ProviderId; name: string } {
  const slash = ref.indexOf('/')
  if (slash > 0) {
    const provider = ref.slice(0, slash)
    if (isApiProvider(provider)) return { provider, name: ref.slice(slash + 1) }
  }
  return { provider: 'ollama', name: ref }
}

export function modelRef(provider: ProviderId, name: string): string {
  return provider === 'ollama' ? name : `${provider}/${name}`
}

const HIDDEN = /embed|tts|whisper|dall-e|dalle|moderation|imagen|transcri|realtime|audio|rerank|veo|image-gen|imagine|-image\b/i
const VISION = /gpt-4o|gpt-4\.1|gpt-5|gpt-6|claude|gemini|pixtral|vision|llava|qwen.*vl|grok|o[134]/i
const THINKING = /reasoner|thinking|o1|o3|o4/i

/** Capabilities guessed from the model name. API catalogs do not report them. */
export function capabilitiesFor(modelId: string): string[] | null {
  if (HIDDEN.test(modelId)) return null
  const capabilities = ['completion', 'tools']
  if (VISION.test(modelId)) capabilities.push('vision')
  if (THINKING.test(modelId)) capabilities.push('thinking')
  return capabilities
}

export function describeApiModel(provider: ApiProviderId, id: string): ModelInfo | null {
  const capabilities = capabilitiesFor(id)
  if (!capabilities) return null
  return {
    name: modelRef(provider, id),
    provider,
    sizeBytes: 0,
    parameterSize: '',
    quantization: '',
    capabilities,
    contextLength: null
  }
}

/** The agent stores images as base64 strings. A raw buffer is encoded the same way. */
export function asBase64(image: string | Uint8Array): string {
  return typeof image === 'string' ? image : Buffer.from(image).toString('base64')
}

/** A data URL for a base64 image, guessed from the bytes when the type was not kept. */
export function imageDataUrl(base64: string): string {
  const mime = base64.startsWith('/9j/') ? 'image/jpeg' : base64.startsWith('UklGR') ? 'image/webp' : 'image/png'
  return `data:${mime};base64,${base64}`
}
