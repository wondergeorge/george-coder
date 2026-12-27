import { ToolError, optionalNumberArg, stringArg, truncateMiddle, type ToolDef } from './types'

/** Semantic search over the project's codebase index. */

const MAX_TEXT_PER_HIT = 2500
const MAX_TOTAL_CHARS = 12_000

const NOT_READY =
  'Semantic search is not ready for this project yet (no embedding model is reachable, or the index is still building). Use glob, search and read_file instead, and try again later.'

const searchCodebase: ToolDef = {
  name: 'search_codebase',
  kind: 'read',
  description:
    "Search the project's code by meaning, for example \"where chat sessions are saved\" or \"code that validates the token\". Returns matching places as path:startLine with the code. Use it when you do not know the exact identifier; use search (ripgrep) when you do.",
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to look for, in plain language.' },
      k: { type: 'integer', description: 'How many places to return. Defaults to 8, maximum 20.' }
    },
    required: ['query']
  },
  async run(args, context) {
    const query = stringArg(args, 'query').trim()
    if (!query) throw new ToolError('The query is empty.')
    const limit = Math.min(20, Math.max(1, Math.round(optionalNumberArg(args, 'k') ?? 8)))

    const index = context.index
    if (!index) throw new ToolError(NOT_READY)
    const status = index.getStatus()
    if (status.state !== 'ready') throw new ToolError(`${NOT_READY} (${status.message})`)

    const hits = await index.query(query, limit, context.signal)
    if (!hits || hits.length === 0) throw new ToolError(NOT_READY)

    const parts: string[] = []
    let total = 0
    for (const hit of hits) {
      const header = `${hit.path}:${hit.startLine}`
      const body = truncateMiddle(hit.text, MAX_TEXT_PER_HIT, 0.9)
      const piece = `${header}\n${body}`
      if (total + piece.length > MAX_TOTAL_CHARS && parts.length > 0) {
        parts.push(`[... ${hits.length - parts.length} more matches were found but left out to save context. Narrow the query.]`)
        break
      }
      parts.push(piece)
      total += piece.length
    }
    const listing = parts.join('\n\n')
    return { content: listing, display: truncateMiddle(listing, 30_000, 0.8), summary: `${hits.length} matches` }
  }
}

export const codebaseTools: ToolDef[] = [searchCodebase]