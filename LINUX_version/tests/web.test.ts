import { describe, expect, it } from 'vitest'
import { htmlToText, parseDuckDuckGo } from '../src/main/agent/tools/web'
import { makeContext, tempDir } from './helpers'

describe('HTML to text', () => {
  it('drops scripts, styles and comments, keeps the words', () => {
    const html = `
      <html><head><title>Docs</title><style>body { color: red }</style></head>
      <body><!-- a comment -->
        <h1>Getting started</h1>
        <p>Install the package with <code>pnpm add thing</code>.</p>
        <script>console.log("hidden")</script>
        <ul><li>First</li><li>Second</li></ul>
      </body></html>`
    const text = htmlToText(html)
    expect(text).toContain('Getting started')
    expect(text).toContain('Install the package with pnpm add thing.')
    expect(text).toContain('- First')
    expect(text).not.toContain('hidden')
    expect(text).not.toContain('color: red')
    expect(text).not.toContain('a comment')
  })

  it('decodes the common entities', () => {
    expect(htmlToText('<p>a &lt; b &amp;&nbsp;c &quot;d&quot;</p>')).toContain('a < b & c "d"')
  })

  it('turns an empty page into an empty string', () => {
    expect(htmlToText('<html><head></head><body></body></html>')).toBe('')
  })
})

describe('DuckDuckGo parsing', () => {
  const page = `
    <div class="results">
      <div class="result">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs&amp;rut=abc">Example Docs</a>
        <a class="result__snippet" href="#">The official documentation for the thing.</a>
      </div>
      <div class="result">
        <a rel="nofollow" class="result__a" href="https://other.example/page">Other page</a>
        <a class="result__snippet" href="#">A different take.</a>
      </div>
      <div class="result">
        <a rel="nofollow" class="result__a" href="javascript:void(0)">Broken link</a>
      </div>
    </div>`

  it('extracts titles, decoded URLs and snippets', () => {
    const results = parseDuckDuckGo(page)
    expect(results).toHaveLength(2)
    expect(results[0].title).toBe('Example Docs')
    expect(results[0].url).toBe('https://example.com/docs')
    expect(results[0].snippet).toBe('The official documentation for the thing.')
    expect(results[1].url).toBe('https://other.example/page')
  })

  it('returns nothing for a page without results', () => {
    expect(parseDuckDuckGo('<html><body>no results here</body></html>')).toHaveLength(0)
  })
})

describe('the web_search tool', () => {
  it('uses the swapped-in search service and formats the results', async () => {
    const { dir, cleanup } = tempDir()
    try {
      const tool = (await import('../src/main/agent/tools')).ALL_TOOLS.find((item) => item.name === 'web_search')!
      const context = makeContext(dir, {
        webSearch: async () => [{ title: 'Result one', url: 'https://one.example', snippet: 'A snippet.' }]
      })
      const result = await tool.run({ query: 'thing' }, context)
      expect(result.isError).toBeFalsy()
      expect(result.content).toContain('1. Result one')
      expect(result.content).toContain('https://one.example')
      expect(result.summary).toBe('1 results')
    } finally {
      cleanup()
    }
  })

  it('says so when nothing was found', async () => {
    const { dir, cleanup } = tempDir()
    try {
      const tool = (await import('../src/main/agent/tools')).ALL_TOOLS.find((item) => item.name === 'web_search')!
      const context = makeContext(dir, { webSearch: async () => [] })
      const result = await tool.run({ query: 'nothing' }, context)
      expect(result.content).toContain('No results')
    } finally {
      cleanup()
    }
  })

  it('reports a failing search service as an error, not a crash', async () => {
    const { dir, cleanup } = tempDir()
    try {
      const tool = (await import('../src/main/agent/tools')).ALL_TOOLS.find((item) => item.name === 'web_search')!
      const context = makeContext(dir, {
        webSearch: async () => {
          throw new Error('network down')
        }
      })
      // The tool reports the failure as an error result instead of throwing.
      const result = await tool.run({ query: 'thing' }, context)
      expect(result.isError).toBe(true)
      expect(result.content).toContain('network down')
    } finally {
      cleanup()
    }
  })
})