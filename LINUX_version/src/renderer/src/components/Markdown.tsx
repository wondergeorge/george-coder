import { memo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

/** Renders the agent's markdown. Links open in the browser; remote images are not loaded. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
          img: ({ alt }) => <span className="markdown-image-alt">[image: {alt || 'no description'}]</span>
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})
