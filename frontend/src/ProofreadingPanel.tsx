import { useEffect, useRef, useState } from 'react'
import './proofreading.css'

export type ProofSegment = { start: number; text: string }
export type ProofFinding = { from: number; to: number; original: string; message: string; kind: string; suggestions: string[] }
type Props = {
  documentKey: string
  revision: string
  disabled?: boolean
  getSegments: () => ProofSegment[]
  onReplace: (finding: ProofFinding, replacement: string) => boolean
  onClose: () => void
}

const dictionaryKey = 'emberwriter.proofreading.dictionary'
const dialectKey = 'emberwriter.proofreading.dialect'
function readDictionary(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(dictionaryKey) || '[]')
    return Array.isArray(value) ? value.filter((word): word is string => typeof word === 'string') : []
  } catch { return [] }
}

// Harper spans may be Unicode scalar offsets rather than UTF-16 offsets.
// Never offer a replacement unless its exact source text matches the span.
function exactSpan(text: string, start: number, end: number, original: string) {
  if (text.slice(start, end) === original) return { start, end }
  const chars = Array.from(text)
  const from = chars.slice(0, start).join('').length
  const to = chars.slice(0, end).join('').length
  return text.slice(from, to) === original ? { start: from, end: to } : null
}

// Bound each worker request without splitting ordinary words at a chunk boundary.
function* boundedSegments(segments: ProofSegment[]): Generator<ProofSegment> {
  for (const segment of segments) {
    let start = 0
    while (start < segment.text.length) {
      let end = Math.min(start + 12000, segment.text.length)
      if (end < segment.text.length) {
        const chunk = segment.text.slice(start, end)
        const boundary = Math.max(chunk.lastIndexOf(' '), chunk.lastIndexOf('\n'))
        if (boundary > 0) end = start + boundary + 1
        else if (/[\uD800-\uDBFF]/.test(segment.text.charAt(end - 1))) end--
      }
      yield { start: segment.start + start, text: segment.text.slice(start, end) }
      start = end
    }
  }
}

export default function ProofreadingPanel(props: Props) {
  const { documentKey, revision, disabled, onClose } = props
  const latest = useRef(props)
  latest.current = props
  const request = useRef(0)
  const [dialect, setDialect] = useState(() => localStorage.getItem(dialectKey) === 'British' ? 'British' : 'American')
  const [findings, setFindings] = useState<ProofFinding[]>([])
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('Check your current draft locally. No AI model or browser dictionary required.')
  const [snapshot, setSnapshot] = useState<{ key: string; revision: string } | null>(null)
  const stale = !!snapshot && (snapshot.key !== documentKey || snapshot.revision !== revision)

  useEffect(() => () => { request.current++ }, [])

  async function scan() {
    const id = ++request.current
    const source = latest.current
    const segments = source.getSegments()
    setBusy(true); setFindings([]); setSnapshot(null); setStatus('Checking spelling and grammar locally...')
    try {
      const [{ WorkerLinter, Dialect, SuggestionKind }, { binary }] = await Promise.all([
        import('harper.js'), import('harper.js/binary'),
      ])
      const linter = new WorkerLinter({ binary, dialect: dialect === 'British' ? Dialect.British : Dialect.American })
      const results: ProofFinding[] = []
      let truncated = false
      try {
        await linter.setup()
        await linter.importWords(readDictionary())
        for (const segment of boundedSegments(segments)) {
          if (request.current !== id) return
          if (!segment.text.trim()) continue
          const lints = await linter.lint(segment.text, { language: 'plaintext' })
          for (const lint of lints) {
            const original = lint.get_problem_text()
            const span = lint.span()
            const range = exactSpan(segment.text, span.start, span.end, original)
            span.free()
            const suggestions = lint.suggestions()
            const replacements = suggestions.filter(s => s.kind() === SuggestionKind.Replace || s.kind() === SuggestionKind.Remove).slice(0, 4).map(s => s.get_replacement_text())
            suggestions.forEach(s => s.free())
            if (range && original && results.length < 250) {
              results.push({ from: segment.start + range.start, to: segment.start + range.end, original, message: lint.message(), kind: lint.lint_kind(), suggestions: replacements })
            } else if (results.length >= 250) truncated = true
            lint.free()
          }
          if (truncated) break
        }
      } finally { await linter.dispose() }
      if (request.current !== id) return
      if (latest.current.documentKey !== source.documentKey || latest.current.revision !== source.revision) {
        setStatus('Draft changed during the check. Run the check again.')
        return
      }
      setSnapshot({ key: source.documentKey, revision: source.revision })
      setFindings(results)
      setStatus(results.length ? `${results.length} suggestions${truncated ? ' (first 250)' : ''}. Review each before applying.` : 'No spelling or grammar issues found.')
    } catch (error) {
      if (request.current === id) setStatus(`Proofreading failed: ${String(error)}. Try again.`)
    } finally { if (request.current === id) setBusy(false) }
  }

  function apply(finding: ProofFinding, replacement: string) {
    if (stale || disabled || !snapshot) return
    if (!latest.current.onReplace(finding, replacement)) {
      setStatus('Text changed or the selection crosses formatting. Run the check again.')
      return
    }
    setFindings([]); setSnapshot(null); setStatus('Correction applied. Check again to review remaining issues.')
  }

  function addWord(finding: ProofFinding) {
    const words = readDictionary()
    if (!words.includes(finding.original)) localStorage.setItem(dictionaryKey, JSON.stringify([...words, finding.original]))
    setFindings(current => current.filter(item => item.original.toLowerCase() !== finding.original.toLowerCase()))
    setStatus(`Added "${finding.original}" to your local dictionary.`)
  }

  return <section className="proofreading-panel" aria-label="Spelling and grammar">
    <div className="proofreading-controls">
      <strong>Spelling &amp; Grammar</strong>
      <select aria-label="Proofreading language" value={dialect} disabled={busy} onChange={e => {
        setDialect(e.target.value); localStorage.setItem(dialectKey, e.target.value); setFindings([]); setSnapshot(null); setStatus('Language changed. Check the draft again.')
      }}><option value="American">US English</option><option value="British">UK English</option></select>
      <button type="button" onClick={() => void scan()} disabled={busy || disabled}>{busy ? 'Checking...' : 'Check draft'}</button>
      <button type="button" onClick={onClose} aria-label="Close proofreading">Close</button>
    </div>
    <p role="status">{stale ? 'Draft changed. Check again before applying suggestions.' : status}</p>
    {!stale && findings.length > 0 && <div className="proofreading-findings">
      {findings.map((finding, index) => <article key={`${finding.from}:${finding.to}:${index}`}>
        <div><strong>{finding.original}</strong> <span>{finding.message}</span></div>
        <div className="proofreading-actions">
          {finding.suggestions.map((replacement, i) => <button key={i} type="button" disabled={disabled} onClick={() => apply(finding, replacement)}>{replacement || 'Remove'}</button>)}
          <button type="button" onClick={() => setFindings(current => current.filter(item => item !== finding))}>Ignore</button>
          <button type="button" onClick={() => setFindings(current => current.filter(item => item.original.toLowerCase() !== finding.original.toLowerCase()))}>Ignore all</button>
          {['spelling','typo'].includes(finding.kind.toLowerCase()) && /^[\p{L}'?-]+$/u.test(finding.original) && <button type="button" onClick={() => addWord(finding)}>Add to dictionary</button>}
        </div>
      </article>)}
    </div>}
  </section>
}
