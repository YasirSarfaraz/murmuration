import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import { cn } from '../lib/format';

/**
 * Markdown for agent output. Raw HTML is not rendered (react-markdown default), so agent text cannot inject markup;
 * links never navigate the app — safe http(s) links open in the system browser through the main process.
 */
export const Markdown = memo(function Markdown({ text, className, streaming }: { text: string; className?: string; streaming?: boolean }) {
  return (
    <div className={cn('markdown', streaming && 'streaming-caret', className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        components={{
          a: ({ href, children }) => (
            <a
              onClick={(e) => {
                e.preventDefault();
                if (href && /^https?:\/\//i.test(href)) void window.alien.openExternal(href);
              }}
              title={href}
            >
              {children}
            </a>
          ),
          img: ({ alt }) => <span className="text-faint">[image{alt ? `: ${alt}` : ''}]</span>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
