import { Check, Copy } from "lucide-react"
import { Fragment, useMemo, useState } from "react"

export type MarkdownInlineToken =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "bold"; children: MarkdownInlineToken[] }
  | { type: "italic"; children: MarkdownInlineToken[] }
  | { type: "strike"; children: MarkdownInlineToken[] }
  | { type: "link"; label: string; href: string }
  | { type: "fui-url"; value: string }

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "code"; language: string; code: string }
  | { type: "blockquote"; lines: string[] }
  | { type: "ul"; items: string[] }
  | { type: "ol"; start: number; items: string[] }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "hr" }
  | { type: "paragraph"; text: string }

const SAFE_LINK_PROTOCOL = /^(https?:|mailto:)/i

export function isSafeMarkdownHref(href: string): boolean {
  const trimmed = href.trim()
  if (!trimmed) return false
  return SAFE_LINK_PROTOCOL.test(trimmed)
}

function splitTableCells(line: string): string[] {
  const stripped = line.trim().replace(/^\|/, "").replace(/\|$/, "")
  return stripped.split("|").map((cell) => cell.trim())
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.includes("|")) return false
  const cells = splitTableCells(trimmed)
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell))
}

export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const normalized = source.replace(/\r\n?/g, "\n")
  const lines = normalized.split("\n")
  const blocks: MarkdownBlock[] = []
  let i = 0

  const isBlockStart = (idx: number): boolean => {
    const line = lines[idx] ?? ""
    if (!line.trim()) return true
    if (/^\s*```/.test(line)) return true
    if (/^\s*#{1,4}\s+/.test(line)) return true
    if (/^\s*([-*_])\1\1+\s*$/.test(line)) return true
    if (/^\s*>\s?/.test(line)) return true
    if (/^\s*[-*+]\s+/.test(line)) return true
    if (/^\s*\d+\.\s+/.test(line)) return true
    if (line.includes("|") && idx + 1 < lines.length && isTableSeparatorLine(lines[idx + 1] ?? "")) return true
    return false
  }

  while (i < lines.length) {
    const line = lines[i] ?? ""
    if (!line.trim()) {
      i += 1
      continue
    }

    // Fenced code block
    const fenceMatch = line.match(/^\s*```([A-Za-z0-9._+-]*)\s*$/)
    if (fenceMatch) {
      const language = fenceMatch[1] ?? ""
      i += 1
      const codeLines: string[] = []
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i] ?? "")) {
        codeLines.push(lines[i] ?? "")
        i += 1
      }
      if (i < lines.length) i += 1
      blocks.push({ type: "code", language, code: codeLines.join("\n") })
      continue
    }

    // Horizontal rule
    if (/^\s*([-*_])\1\1+\s*$/.test(line)) {
      blocks.push({ type: "hr" })
      i += 1
      continue
    }

    // Heading
    const headingMatch = line.match(/^\s*(#{1,4})\s+(.+?)\s*#*\s*$/)
    if (headingMatch) {
      blocks.push({
        type: "heading",
        level: headingMatch[1]!.length as 1 | 2 | 3 | 4,
        text: headingMatch[2]!,
      })
      i += 1
      continue
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
        quoteLines.push((lines[i] ?? "").replace(/^\s*>\s?/, ""))
        i += 1
      }
      blocks.push({ type: "blockquote", lines: quoteLines })
      continue
    }

    // GFM table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1] ?? "")) {
      const headers = splitTableCells(line)
      i += 2
      const rows: string[][] = []
      while (i < lines.length) {
        const rowLine = lines[i] ?? ""
        if (!rowLine.trim() || !rowLine.includes("|")) break
        rows.push(splitTableCells(rowLine))
        i += 1
      }
      blocks.push({ type: "table", headers, rows })
      continue
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""))
        i += 1
      }
      blocks.push({ type: "ul", items })
      continue
    }

    // Ordered list
    const olMatch = line.match(/^\s*(\d+)\.\s+(.+)$/)
    if (olMatch) {
      const start = Number.parseInt(olMatch[1]!, 10) || 1
      const items: string[] = []
      while (i < lines.length) {
        const nextMatch = (lines[i] ?? "").match(/^\s*\d+\.\s+(.+)$/)
        if (!nextMatch) break
        items.push(nextMatch[1]!)
        i += 1
      }
      blocks.push({ type: "ol", start, items })
      continue
    }

    // Paragraph (join consecutive non-block lines)
    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length && !isBlockStart(i)) {
      paraLines.push(lines[i] ?? "")
      i += 1
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") })
  }

  return blocks
}

const INLINE_PATTERN =
  /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)|(ui:\/\/[A-Za-z0-9_-]+)/g

export function parseInlineTokens(text: string): MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = []
  let lastIndex = 0
  const pattern = new RegExp(INLINE_PATTERN.source, "g")

  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const start = match.index
    if (start > lastIndex) {
      tokens.push({ type: "text", value: text.slice(lastIndex, start) })
    }

    if (match[1]) {
      tokens.push({ type: "code", value: match[1].slice(1, -1) })
    } else if (match[2] && match[3] && match[4]) {
      const label = match[3]
      const href = match[4]
      if (href.startsWith("ui://")) {
        tokens.push({ type: "fui-url", value: href })
      } else if (isSafeMarkdownHref(href)) {
        tokens.push({ type: "link", label, href })
      } else {
        tokens.push({ type: "text", value: `${label} (${href})` })
      }
    } else if (match[5] && match[6]) {
      tokens.push({ type: "bold", children: parseInlineTokens(match[6]) })
    } else if (match[7] && match[8]) {
      tokens.push({ type: "strike", children: parseInlineTokens(match[8]) })
    } else if (match[9] && match[10]) {
      tokens.push({ type: "italic", children: parseInlineTokens(match[10]) })
    } else if (match[11]) {
      tokens.push({ type: "fui-url", value: match[11] })
    }

    lastIndex = pattern.lastIndex
  }

  if (lastIndex < text.length) {
    tokens.push({ type: "text", value: text.slice(lastIndex) })
  }
  return tokens
}

function renderInlineTokens(
  tokens: MarkdownInlineToken[],
  onCopyText?: (value: string, label: string) => void,
  onOpenExternalUrl?: (url: string) => void,
  keyPrefix = "t",
) {
  return tokens.map((token, idx) => {
    const key = `${keyPrefix}-${idx}`
    if (token.type === "text") {
      const lines = token.value.split("\n")
      return (
        <Fragment key={key}>
          {lines.map((part, lineIdx) => (
            <Fragment key={`${key}-l-${lineIdx}`}>
              {lineIdx > 0 ? <br /> : null}
              {part}
            </Fragment>
          ))}
        </Fragment>
      )
    }
    if (token.type === "code") {
      return (
        <code key={key} className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-sky-700 dark:text-sky-200">
          {token.value}
        </code>
      )
    }
    if (token.type === "bold") {
      return <strong key={key} className="font-semibold text-foreground">{renderInlineTokens(token.children, onCopyText, onOpenExternalUrl, key)}</strong>
    }
    if (token.type === "italic") {
      return <em key={key} className="italic">{renderInlineTokens(token.children, onCopyText, onOpenExternalUrl, key)}</em>
    }
    if (token.type === "strike") {
      return <del key={key} className="opacity-70">{renderInlineTokens(token.children, onCopyText, onOpenExternalUrl, key)}</del>
    }
    if (token.type === "fui-url") {
      return (
        <button
          key={key}
          type="button"
          onClick={() => onCopyText?.(token.value, "FairyGUI URL")}
          title="点击复制 FairyGUI URL"
          className="inline-flex items-center rounded bg-sky-500/15 px-1 py-0.5 font-mono text-[11px] text-sky-700 hover:bg-sky-500/25 dark:text-sky-300"
        >
          {token.value}
        </button>
      )
    }
    return (
      <a
        key={key}
        href={token.href}
        target="_blank"
        rel="noreferrer noopener"
        onClick={(event) => {
          if (onOpenExternalUrl) {
            event.preventDefault()
            onOpenExternalUrl(token.href)
          }
        }}
        className="text-sky-700 underline decoration-sky-500/50 underline-offset-2 hover:text-sky-600 dark:text-sky-400 dark:hover:text-sky-300"
      >
        {token.label}
      </a>
    )
  })
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false)

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    }).catch(() => undefined)
  }

  return (
    <div className="my-1.5 overflow-hidden rounded-lg border border-border bg-code-bg">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-code-header-bg px-2.5 py-1 text-[10px] text-muted-foreground">
        <span className="font-mono uppercase">{language || "code"}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          {copied ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3" />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre className="overflow-x-auto p-2.5 font-mono text-[11px] leading-relaxed text-code-foreground">
        <code>{code}</code>
      </pre>
    </div>
  )
}

export function ChatMarkdown({
  content,
  onCopyText,
  onOpenExternalUrl,
}: {
  content: string
  onCopyText?: (value: string, label: string) => void
  onOpenExternalUrl?: (url: string) => void
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content])

  return (
    <div className="space-y-2 break-words text-xs leading-relaxed">
      {blocks.map((block, index) => {
        const key = `b-${index}`
        switch (block.type) {
          case "heading": {
            const cls = block.level === 1
              ? "text-sm font-semibold text-foreground"
              : block.level === 2
                ? "text-[13px] font-semibold text-foreground"
                : "text-xs font-semibold text-foreground"
            return <div key={key} className={cls}>{renderInlineTokens(parseInlineTokens(block.text), onCopyText, onOpenExternalUrl, key)}</div>
          }
          case "code":
            return <CodeBlock key={key} language={block.language} code={block.code} />
          case "hr":
            return <hr key={key} className="my-2 border-border/70" />
          case "blockquote":
            return (
              <blockquote key={key} className="border-l-2 border-sky-400/50 pl-2.5 text-muted-foreground">
                {block.lines.map((line, lineIdx) => (
                  <p key={`${key}-q-${lineIdx}`}>{renderInlineTokens(parseInlineTokens(line), onCopyText, onOpenExternalUrl, `${key}-q-${lineIdx}`)}</p>
                ))}
              </blockquote>
            )
          case "ul":
            return (
              <ul key={key} className="list-disc space-y-1 pl-4">
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-li-${itemIdx}`}>{renderInlineTokens(parseInlineTokens(item), onCopyText, onOpenExternalUrl, `${key}-li-${itemIdx}`)}</li>
                ))}
              </ul>
            )
          case "ol":
            return (
              <ol key={key} start={block.start} className="list-decimal space-y-1 pl-4">
                {block.items.map((item, itemIdx) => (
                  <li key={`${key}-li-${itemIdx}`}>{renderInlineTokens(parseInlineTokens(item), onCopyText, onOpenExternalUrl, `${key}-li-${itemIdx}`)}</li>
                ))}
              </ol>
            )
          case "table":
            return (
              <div key={key} className="overflow-x-auto rounded-md border border-border/70">
                <table className="w-full border-collapse text-[11px]">
                  <thead className="bg-muted/50">
                    <tr>
                      {block.headers.map((header, cellIdx) => (
                        <th key={`${key}-h-${cellIdx}`} className="border-b border-border/70 px-2 py-1 text-left font-medium">
                          {renderInlineTokens(parseInlineTokens(header), onCopyText, onOpenExternalUrl, `${key}-h-${cellIdx}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/50">
                    {block.rows.map((row, rowIdx) => (
                      <tr key={`${key}-r-${rowIdx}`}>
                        {block.headers.map((_h, cellIdx) => (
                          <td key={`${key}-r-${rowIdx}-c-${cellIdx}`} className="px-2 py-1 align-top">
                            {renderInlineTokens(parseInlineTokens(row[cellIdx] ?? ""), onCopyText, onOpenExternalUrl, `${key}-r-${rowIdx}-c-${cellIdx}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          case "paragraph":
            return <p key={key}>{renderInlineTokens(parseInlineTokens(block.text), onCopyText, onOpenExternalUrl, key)}</p>
        }
      })}
    </div>
  )
}
