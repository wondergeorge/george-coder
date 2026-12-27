import { AbortedError, heldFetch } from '../../ollama'
import type { WebSearchService } from './types'
import { ToolError, optionalNumberArg, stringArg, truncateMiddle, type ToolDef, type ToolResult } from './types'

/**
 * The agent's window to the internet: fetch_url reads any page as text,
 * web_search finds pages by keywords. Read-only by design — neither tool
 * writes anything or needs command approval.
 */

const FETCH_TIMEOUT_MS = 20_000
const MAX_BODY_BYTES = 3 * 1024 * 1024
const MAX_TEXT_FOR_MODEL = 15_000
const MAX_RESULTS = 8

// ------------------------------------------------------------------- HTML

const SKIP_ELEMENT = /(script|style|noscript|template|svg|head|iframe|object|embed)/i

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)))
    .replace(/&nbsp;/g, ' ')
}

/** Remove comments, scripts and styles, then unwrap the remaining tags. */
export function htmlToText(html: string): string {
  let text = html.replace(/<!--[\s\S]*?-->/g, ' ')
  // Blocks whose whole content is dropped together with their tags.
  text = text.replace(new RegExp(`<(${SKIP_ELEMENT.source})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, 'gi'), ' ')
  text = text.replace(new RegExp(`<(${SKIP_ELEMENT.source})\\b[^>]*/?>`, 'gi'), ' ')
  // Line breaks around block-level elements keep the structure readable.
  text = text.replace(/<\/(p|div|li|tr|h[1-6]|section|article|pre|blockquote|table|ul|ol)>/gi, '\n')
  text = text.replace(/<(br|hr)\b[^>]*>/gi, '\n')
  text = text.replace(/<li\b[^>]*>/gi, '\n- ')
  text = text.replace(/<[^>]+>/g, '')
  text = decodeEntities(text)
  return text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim()
}

function titleOf(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  if (!match) return null
  const title = decodeEntities(match[1].replace(/\s+/g, ' ').trim())
  return title || null
}

function contentTypeOf(response: Response): string {
  return (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
}

async function readBody(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return response.text().catch(() => '')
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > limit) {
      await reader.cancel().catch(() => {})
      break
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

function normalizeUrl(raw: string): string {
  let candidate = raw.trim()
  if (!candidate) throw new ToolError('The url is empty.')
  if (!/^https?:\/\//i.test(candidate)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) throw new ToolError(`Only http and https pages can be fetched, not "${candidate}".`)
    candidate = `https://${candidate}`
  }
  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    throw new ToolError(`"${raw}" is not a valid URL.`)
  }
  return url.toString()
}

const fetchUrl: ToolDef = {
  name: 'fetch_url',
  kind: 'read',
  description:
    'Fetch a web page or API response and return its content as text. HTML is reduced to readable text, JSON is returned as it is. Use it for documentation, error reports and anything on the internet you need to read.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'The http(s) URL to read.' }
    },
    required: ['url']
  },
  async run(args): Promise<ToolResult> {
    const url = normalizeUrl(stringArg(args, 'url'))
    const session = heldFetch(AbortSignal.timeout(FETCH_TIMEOUT_MS))
    try {
      const response = await session.fetch(url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0 (George Coder agent)', Accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5' }
      })
      const type = contentTypeOf(response)
      const body = await readBody(response, MAX_BODY_BYTES)
      if (!response.ok) {
        return {
          content: `The server answered ${response.status} for ${url}.\nBody (first 2000 characters):\n${body.slice(0, 2000) || '(empty)'}`,
          isError: true,
          summary: `HTTP ${response.status}`
        }
      }
      let text: string
      let label = url
      if (type.includes('html')) {
        const title = titleOf(body)
        if (title) label = `${title} — ${url}`
        text = htmlToText(body)
        if (!text) return { content: `${url} has no readable text (it may be rendered by JavaScript).`, summary: 'no text' }
      } else if (type.includes('json')) {
        text = body
      } else if (type.startsWith('text/') || type === '' || type.includes('xml')) {
        text = body
      } else {
        return { content: `${url} serves ${type || 'an unknown content type'}, which cannot be shown as text.`, summary: type || 'binary' }
      }
      const truncated = text.length > MAX_TEXT_FOR_MODEL
      const content = truncated
        ? truncateMiddle(text, MAX_TEXT_FOR_MODEL, 0.7)
        : text
      return {
        content: `${label}\n\n${content}`,
        display: truncateMiddle(text, 30_000, 0.8),
        summary: truncated ? `${MAX_TEXT_FOR_MODEL / 1000}k chars (truncated)` : `${text.length} chars`
      }
    } catch (error) {
      if (error instanceof AbortedError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new ToolError(`Could not fetch ${url}: ${message}. Check the address, and whether the machine has an internet connection.`)
    } finally {
      session.release()
    }
  }
}

// -------------------------------------------------------------- web search

export interface SearchResult {
  title: string
  url: string
  snippet: string
}

/** Parse the DuckDuckGo HTML results page into titles, links and snippets. */
export function parseDuckDuckGo(html: string): SearchResult[] {
  const results: SearchResult[] = []
  const block = /<a[^>]+class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]+class="result__a"|$)/g
  let match: RegExpExecArray | null
  while ((match = block.exec(html)) !== null && results.length < MAX_RESULTS) {
    let url = decodeEntities(match[1])
    // The link is often wrapped in a redirect; take the target when it is there.
    const target = /uddg=([^&"]+)/.exec(url)
    if (target) {
      try {
        url = decodeURIComponent(target[1])
      } catch {
        // Keep the redirect URL when it cannot be decoded.
      }
    }
    if (!/^https?:\/\//i.test(url)) continue
    const title = htmlToText(match[2])
    // The snippet is an element inside the block that follows the link.
    const snippetBlock = /<[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:td|div|span)>/i.exec(match[3])
    const snippet = snippetBlock ? htmlToText(snippetBlock[1]) : ''
    if (!title) continue
    results.push({ title, url, snippet })
  }
  return results
}

/**
 * The default web search: DuckDuckGo's HTML endpoint, which needs no key.
 * The function shape matches WebSearchService so a keyed service can replace it.
 */
async function duckDuckGoSearch(query: string): Promise<SearchResult[]> {
  const session = heldFetch(AbortSignal.timeout(FETCH_TIMEOUT_MS))
  try {
    const response = await session.fetch('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'Mozilla/5.0 (George Coder agent)'
      },
      body: new URLSearchParams({ q: query, kl: 'wt-wt' }).toString()
    })
    if (!response.ok) throw new Error(`The search service answered ${response.status}. Try again, or rephrase the query.`)
    const html = await readBody(response, MAX_BODY_BYTES)
    return parseDuckDuckGo(html)
  } finally {
    session.release()
  }
}

const webSearch: ToolDef = {
  name: 'web_search',
  kind: 'read',
  description:
    'Search the web and return the top results as titles, URLs and snippets. Use fetch_url to read any of the pages you find. Good for documentation, error messages and current information.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to search for, in a few keywords.' },
      max_results: { type: 'integer', description: 'How many results to return. Defaults to 8.' }
    },
    required: ['query']
  },
  async run(args, context): Promise<ToolResult> {
    const query = stringArg(args, 'query').trim()
    if (!query) throw new ToolError('The query is empty.')
    const limit = Math.min(MAX_RESULTS, Math.max(1, Math.round(optionalNumberArg(args, 'max_results') ?? MAX_RESULTS)))

    // Tests swap the service out; the default talks to the real internet.
    const search: WebSearchService = context.webSearch ?? duckDuckGoSearch
    let results: SearchResult[]
    try {
      results = await search(query)
    } catch (error) {
      if (error instanceof AbortedError) throw error
      return {
        content: `Error: the search failed: ${error instanceof Error ? error.message : String(error)}. Try again, or rephrase the query.`,
        isError: true,
        summary: 'failed'
      }
    }
    if (results.length === 0) {
      return { content: `No results for "${query}". Try different words.`, summary: 'no results' }
    }
    const shown = results.slice(0, limit)
    const listing = shown
      .map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}${result.snippet ? `\n   ${result.snippet}` : ''}`)
      .join('\n')
    return {
      content: `${listing}\n\nUse fetch_url to read a page that looks relevant.`,
      display: listing,
      summary: `${shown.length} results`
    }
  }
}

export const webTools: ToolDef[] = [fetchUrl, webSearch]