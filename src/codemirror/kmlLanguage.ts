import {
	HighlightStyle,
	LanguageSupport,
	StreamLanguage,
	StringStream,
} from '@codemirror/language'
import { Tag, tags } from '@lezer/highlight'
import { EmphasisMatcher, type EmphasisRange } from '../emphasis.ts'
import {
	type LegacyCodeMode,
	readLegacyToken,
	resolveLegacyLang,
	startLegacyState,
} from './legacyModes.ts'

type KmlState = {
	line: number
	inFrontmatter: boolean
	inCodeBlock: boolean
	inDollarDisplay: boolean
	inBracketDisplay: boolean
	inHtmlFence: boolean
	/**
	 * Bold, italic and highlights on this line; null until its first inline
	 * token. The stream sees one line at a time, so one that continues on the
	 * next line is not paired.
	 */
	emphasis: EmphasisRange[] | null
	/** Style of the whole line, e.g. a heading. Emphasis is added to it. */
	lineStyle: 'heading' | 'list' | 'quote' | null
	codeInnerMode: LegacyCodeMode | null
	codeInnerState: unknown
	/** Heuristic: previous non-blank line was a list marker line. */
	listContinuationCandidate: boolean
}

const markTag = Tag.define()

const escapableInlineChars = new Set([
	'\\',
	'$',
	'*',
	'=',
	'`',
	'[',
	']',
	'^',
	'_',
	'{',
	'}',
	'(',
	')',
	'<',
	'>',
	'|',
	'.',
])

function trimmedFrom(stream: StringStream, pos: number): string {
	return stream.string.slice(pos).trim()
}

function isFenceLine(stream: StringStream, pos: number): boolean {
	return /^\s*---\s*$/.test(stream.string.slice(pos))
}

function isEscapedAt(line: string, pos: number): boolean {
	let slashCount = 0
	for (let i = pos - 1; i >= 0 && line[i] === '\\'; i--) {
		slashCount++
	}
	return slashCount % 2 === 1
}

function isEscapableInlineChar(ch: string | undefined): boolean {
	return ch !== undefined && escapableInlineChars.has(ch)
}

function findUnescaped(line: string, needle: string, from: number): number {
	let pos = line.indexOf(needle, from)
	while (pos >= 0) {
		if (!isEscapedAt(line, pos)) return pos
		pos = line.indexOf(needle, pos + needle.length)
	}
	return -1
}

function runLength(line: string, pos: number): number {
	let n = 0
	while (pos + n < line.length && line[pos + n] === line[pos]) n++
	return n
}

/** Inline code closes at a run of exactly as many backticks as opened it. */
function findBacktickRun(line: string, width: number, from: number): number {
	let pos = line.indexOf('`', from)
	while (pos >= 0) {
		const escaped = isEscapedAt(line, pos)
		const run = escaped ? 1 : runLength(line, pos)
		if (!escaped && run === width) return pos
		pos = line.indexOf('`', pos + run)
	}
	return -1
}

/** Pair the emphasis delimiters of one line, starting at `from`. */
function scanEmphasis(line: string, from: number): EmphasisRange[] {
	const matcher = new EmphasisMatcher()
	const ranges: EmphasisRange[] = []
	// Emphasis does not cross table cells.
	const isTableRow = /^\s*\|/.test(line.slice(from))
	const stream = new StringStream(line, 4, 4)
	stream.pos = from
	while (!stream.eol()) {
		if (eatAtomic(stream)) continue
		const at = stream.pos
		const run = runLength(line, at)
		if (line[at] === '\\' && isEscapableInlineChar(line[at + 1])) {
			stream.pos = at + 2
		} else if (line[at] === '*') {
			ranges.push(...matcher.stars(at, run))
			stream.pos = at + run
		} else if (line[at] === '=') {
			const after = line.charAt(at + run)
			ranges.push(
				...matcher.equals(
					at,
					run,
					line.charAt(at - 1),
					isTableRow && after === '|' ? '' : after,
				),
			)
			stream.pos = at + run
		} else {
			if (isTableRow && line[at] === '|') matcher.reset()
			stream.pos = at + 1
		}
	}
	// Emphasis still being typed is shown up to the end of the line.
	for (const { kind, from } of matcher.unclosed) {
		ranges.push({
			kind,
			from,
			contentFrom: from + (kind === 'strong' ? 2 : 1),
			contentTo: line.length,
			to: line.length,
		})
	}
	return ranges
}

function emphasisAt(ranges: EmphasisRange[], pos: number): string | null {
	const kinds = ranges
		.filter((range) => pos >= range.from && pos < range.to)
		.map((range) => range.kind)
	return kinds.sort().join(' ') || null
}

/** Where the delimiter that covers `pos` ends, or -1. */
function delimiterEnd(ranges: EmphasisRange[], pos: number): number {
	for (const { from, contentFrom, contentTo, to } of ranges) {
		if (pos >= from && pos < contentFrom) return contentFrom
		if (pos >= contentTo && pos < to) return to
	}
	return -1
}

function looksLikeBlockStartText(text: string): boolean {
	const u = text.trimStart()
	return (
		/^#/.test(u) ||
		/^>(?:\s|$)/.test(u) ||
		/^\$\$/.test(u) ||
		/^\\\[(?:\s|$)/.test(u) ||
		/^```/.test(u) ||
		/^:::html\s*$/.test(u) ||
		/^---\s*$/.test(u) ||
		/^-\s/.test(u) ||
		/^-\[[^\]]+\]\s+/.test(u) ||
		/^=\[[^\]]+\]\s+/.test(u) ||
		/^=(?:[0-9]+|[aAiI])\.(?:\s|$)/.test(u)
	)
}

function nextDelimiterIndex(line: string, pos: number): number {
	for (let i = pos; i < line.length; i++) {
		if (line.startsWith('<br>', i) && !isEscapedAt(line, i)) return i
		if (line.startsWith('\\(', i) && !isEscapedAt(line, i)) return i
		if (line.startsWith('\\[', i) && !isEscapedAt(line, i)) return i
		if (line[i] === '\\' && isEscapableInlineChar(line[i + 1])) {
			i++
			continue
		}
		if (line[i] === '*' || line.startsWith('==', i)) return i
		if (line.startsWith('$$', i) && !isEscapedAt(line, i)) return i
		if (line[i] === '`' && !isEscapedAt(line, i)) return i
		if (line[i] === '$' && line[i + 1] !== '$' && !isEscapedAt(line, i)) {
			return i
		}
		if (line.startsWith('^[', i) && !isEscapedAt(line, i)) return i
		if (line[i] === '[' && !isEscapedAt(line, i)) return i
		if (line.startsWith('^{', i) && !isEscapedAt(line, i)) return i
		if (line.startsWith('_{', i) && !isEscapedAt(line, i)) return i
		if (line.startsWith('\\n', i) && !isEscapedAt(line, i)) return i
	}
	return -1
}

function eatBacktickRun(
	stream: StringStream,
	line: string,
	pos: number,
): string {
	const n = runLength(line, pos)
	stream.pos = pos + n
	const close = findBacktickRun(line, n, stream.pos)
	if (close >= 0) {
		stream.pos = close + n
	} else {
		stream.skipToEnd()
	}
	return 'code'
}

/** KML link: first `]` closes label; URL uses nested `(` depth. */
function consumeKmlLink(stream: StringStream): boolean {
	const line = stream.string
	const pos = stream.pos
	if (line[pos] !== '[' || isEscapedAt(line, pos)) return false
	const closeBracket = findUnescaped(line, ']', pos + 1)
	if (closeBracket < 0) return false
	const after = line.slice(closeBracket)
	if (!after.startsWith('](')) return false
	let i = closeBracket + 2
	let depth = 1
	while (i < line.length) {
		const c = line[i]
		if (c === '(' && !isEscapedAt(line, i)) depth++
		else if (c === ')' && !isEscapedAt(line, i)) {
			depth--
			if (depth === 0) {
				stream.pos = i + 1
				return true
			}
		}
		i++
	}
	return false
}

function consumeKmlFootnote(stream: StringStream): boolean {
	const line = stream.string
	const pos = stream.pos
	if (line[pos] !== '^' || line[pos + 1] !== '[' || isEscapedAt(line, pos)) {
		return false
	}
	let depth = 1
	let i = pos + 2
	while (i < line.length) {
		const c = line[i]
		if (c === '[' && !isEscapedAt(line, i)) depth++
		else if (c === ']' && !isEscapedAt(line, i)) {
			depth--
			if (depth === 0) {
				stream.pos = i + 1
				if (stream.string[stream.pos] === '(') {
					let d = 1
					stream.pos++
					while (stream.pos < line.length) {
						const ch = line[stream.pos]
						if (ch === '(' && !isEscapedAt(line, stream.pos)) d++
						else if (ch === ')' && !isEscapedAt(line, stream.pos)) {
							d--
							if (d === 0) {
								stream.pos++
								break
							}
						}
						stream.pos++
					}
				}
				return true
			}
		}
		i++
	}
	return false
}

function consumeBracedAfter(stream: StringStream): boolean {
	const line = stream.string
	let pos = stream.pos + 2
	let depth = 1
	while (pos < line.length) {
		if (
			line[pos] === '\\' &&
			pos + 1 < line.length &&
			(line[pos + 1] === '{' || line[pos + 1] === '}')
		) {
			pos += 2
			continue
		}
		const c = line[pos]
		if (c === '{') depth++
		else if (c === '}') {
			depth--
			if (depth === 0) {
				stream.pos = pos + 1
				return true
			}
		}
		pos++
	}
	return false
}

function dollarDisplaySingleLine(rest: string): boolean {
	if (!rest.startsWith('$$')) return false
	const close = findUnescaped(rest, '$$', 2)
	return close > 2
}

function dollarDisplayFenceOnly(rest: string): boolean {
	return /^\$\$\s*$/.test(rest)
}

function bracketDisplaySingleLine(rest: string): boolean {
	if (!rest.startsWith('\\[')) return false
	const close = findUnescaped(rest, '\\]', 2)
	return close > 2
}

function tokenFrontmatterLine(stream: StringStream): string | null {
	if (stream.sol()) {
		if (stream.match(/[^:\s]+(?=\s*:)/)) {
			stream.match(/\s*:/)
			return 'keyword'
		}
	}
	stream.skipToEnd()
	return 'string'
}

/**
 * Consume one construct that holds no emphasis: code, math, a link and so on.
 * Returns its style, or null if none starts here.
 */
function eatAtomic(stream: StringStream): string | null {
	const line = stream.string
	const pos = stream.pos
	if (isEscapedAt(line, pos)) return null

	if (line.startsWith('<br>', pos)) {
		stream.pos += 4
		return 'keyword'
	}

	if (line[pos] === '`') return eatBacktickRun(stream, line, pos)

	if (line[pos] === '$') {
		const delimiter = line[pos + 1] === '$' ? '$$' : '$'
		const start = pos + delimiter.length
		const close = findUnescaped(line, delimiter, start)
		stream.pos = close >= 0 ? close + delimiter.length : start
		return 'atom'
	}

	if (line.startsWith('\\(', pos) || line.startsWith('\\[', pos)) {
		const close = findUnescaped(
			line,
			line[pos + 1] === '(' ? '\\)' : '\\]',
			pos + 2,
		)
		stream.pos = close >= 0 ? close + 2 : pos + 1
		return close >= 0 ? 'atom' : 'meta'
	}

	if (consumeKmlFootnote(stream)) return 'string.special'

	if (consumeKmlLink(stream)) return 'link'

	if (line.startsWith('^{', pos) || line.startsWith('_{', pos)) {
		if (!consumeBracedAfter(stream)) stream.pos = pos + 2
		return 'atom'
	}

	if (line.startsWith('\\n', pos)) {
		stream.pos += 2
		return 'keyword'
	}

	return null
}

function tokenInlineRich(stream: StringStream, state: KmlState): string | null {
	const line = stream.string
	const pos = stream.pos
	state.emphasis ??= scanEmphasis(line, pos)
	const style = emphasisAt(state.emphasis, pos)

	const atomic = eatAtomic(stream)
	if (atomic) return style?.includes('mark') ? `${atomic} mark` : atomic

	if (line[pos] === '\\' && isEscapableInlineChar(line[pos + 1])) {
		stream.pos = pos + 2
		return style
	}

	if (line[pos] === '*' || line[pos] === '=') {
		const end = delimiterEnd(state.emphasis, pos)
		stream.pos = end >= 0 ? end : pos + runLength(line, pos)
		return style
	}

	const next = nextDelimiterIndex(line, pos)
	stream.pos = next > pos ? next : pos + 1
	return style
}

function initCodeInnerState(state: KmlState, stream: StringStream) {
	if (!state.codeInnerMode) return
	if (state.codeInnerState == null) {
		state.codeInnerState = startLegacyState(state.codeInnerMode, stream)
		return
	}
	if (!state.codeInnerMode.copyState) {
		state.codeInnerState = startLegacyState(state.codeInnerMode, stream)
	}
}

function copyKmlState(state: KmlState): KmlState {
	const next: KmlState = { ...state }
	if (state.codeInnerMode?.copyState && state.codeInnerState != null) {
		next.codeInnerState = state.codeInnerMode.copyState(
			state.codeInnerState,
		)
	} else if (
		state.codeInnerState != null &&
		typeof state.codeInnerState === 'object'
	) {
		try {
			next.codeInnerState = structuredClone(state.codeInnerState)
		} catch {
			next.codeInnerState = state.codeInnerState
		}
	}
	return next
}

const kmlStream = StreamLanguage.define<KmlState>({
	name: 'kml',
	copyState: copyKmlState,

	startState() {
		return {
			line: 0,
			inFrontmatter: false,
			inCodeBlock: false,
			inDollarDisplay: false,
			inBracketDisplay: false,
			inHtmlFence: false,
			emphasis: null,
			lineStyle: null,
			codeInnerMode: null,
			codeInnerState: null,
			listContinuationCandidate: false,
		}
	},

	blankLine(state) {
		state.listContinuationCandidate = false
	},

	tokenTable: {
		code: tags.monospace,
		mark: markTag,
		hr: tags.contentSeparator,
		tag: tags.tagName,
	},

	token(stream, state) {
		if (stream.sol()) {
			state.line += 1
			state.emphasis = null
			state.lineStyle = null
		}

		if (state.inHtmlFence) {
			if (stream.sol()) {
				stream.eatSpace()
				if (/^:::\s*$/.test(stream.string.slice(stream.pos))) {
					state.inHtmlFence = false
					stream.skipToEnd()
					return 'meta'
				}
			}
			stream.skipToEnd()
			return 'tag'
		}

		if (state.inCodeBlock) {
			if (stream.sol()) {
				stream.eatSpace()
				if (stream.match('```')) {
					state.inCodeBlock = false
					state.codeInnerMode = null
					state.codeInnerState = null
					stream.skipToEnd()
					return 'meta'
				}
				initCodeInnerState(state, stream)
			}
			if (state.codeInnerMode && state.codeInnerState != null) {
				try {
					const t = readLegacyToken(
						state.codeInnerMode,
						stream,
						state.codeInnerState,
					)
					return t ?? 'code'
				} catch {
					stream.skipToEnd()
					return 'code'
				}
			}
			stream.skipToEnd()
			return 'code'
		}

		if (state.inFrontmatter) {
			if (stream.sol()) {
				stream.eatSpace()
				if (isFenceLine(stream, stream.pos)) {
					state.inFrontmatter = false
					stream.skipToEnd()
					return 'meta'
				}
			}
			return tokenFrontmatterLine(stream)
		}

		if (state.inDollarDisplay) {
			if (stream.sol()) {
				stream.eatSpace()
				const rest = stream.string.slice(stream.pos)
				if (dollarDisplayFenceOnly(rest)) {
					state.inDollarDisplay = false
					stream.skipToEnd()
					return 'atom'
				}
			}
			stream.skipToEnd()
			return 'atom'
		}

		if (state.inBracketDisplay) {
			if (stream.sol()) {
				stream.eatSpace()
				const t = trimmedFrom(stream, stream.pos)
				if (t === '\\]') {
					state.inBracketDisplay = false
					stream.skipToEnd()
					return 'atom'
				}
			}
			stream.skipToEnd()
			return 'atom'
		}

		if (stream.sol()) {
			stream.eatSpace()
			const pos = stream.pos
			const rest = stream.string.slice(pos)
			const trim = rest.trim()

			if (
				state.listContinuationCandidate &&
				/^(\s{2,})(.+)$/.test(stream.string)
			) {
				const m = /^(\s{2,})(.+)$/.exec(
					stream.string,
				) as RegExpExecArray
				const body = m[2]
				if (!looksLikeBlockStartText(body)) {
					state.lineStyle = 'quote'
					return 'quote'
				}
			}

			if (isFenceLine(stream, pos)) {
				state.listContinuationCandidate = false
				if (state.line === 1) {
					state.inFrontmatter = true
					stream.skipToEnd()
					return 'meta'
				}
				stream.skipToEnd()
				return 'hr'
			}

			if (stream.match('```')) {
				state.listContinuationCandidate = false
				state.inCodeBlock = true
				stream.eatWhile(/[ \t]/)
				let lang = ''
				const beforeLang = stream.pos
				if (stream.match(/[\w.#+-]+/)) {
					lang = stream.string.slice(beforeLang, stream.pos).trim()
				}
				state.codeInnerMode = resolveLegacyLang(lang)
				state.codeInnerState = null
				stream.skipToEnd()
				return lang ? 'meta keyword' : 'meta'
			}

			if (/^:::html\s*$/.test(trim)) {
				state.listContinuationCandidate = false
				state.inHtmlFence = true
				stream.skipToEnd()
				return 'meta'
			}

			const quotePrefix = /^(?:>[ \t]?)+/.exec(rest)
			if (quotePrefix) {
				state.listContinuationCandidate = false
				stream.pos = pos + quotePrefix[0].length
				return 'quote'
			}

			if (trim.startsWith('$$')) {
				state.listContinuationCandidate = false
				if (dollarDisplaySingleLine(rest)) {
					stream.skipToEnd()
					return 'atom'
				}
				if (dollarDisplayFenceOnly(rest)) {
					state.inDollarDisplay = true
					stream.skipToEnd()
					return 'atom'
				}
			}

			if (trim.startsWith('\\[')) {
				state.listContinuationCandidate = false
				if (bracketDisplaySingleLine(rest)) {
					stream.skipToEnd()
					return 'atom'
				}
				state.inBracketDisplay = true
				stream.skipToEnd()
				return 'atom'
			}

			if (trim.startsWith('#')) {
				state.listContinuationCandidate = false
				stream.match(/^#(?:\[\d+\]|#*)/)
				state.lineStyle = 'heading'
				return 'heading'
			}

			if (
				stream.match(/^-\[[^\]]+\]\s+/) ||
				stream.match(/^-\s+/) ||
				stream.match(/^=\[[^\]]+\](?:\s|$)/) ||
				stream.match(/^=(?:\s|$)/) ||
				stream.match(/^=(?:[0-9]+|[A-Za-z]+)[.)]?\s+/) ||
				stream.match(
					/^(?:[0-9]{1,3}|[A-Za-z]|[ivx]+|[IVX]+)[.)](?:\s+|$)/,
				)
			) {
				state.listContinuationCandidate = true
				state.lineStyle = 'list'
				return 'list'
			}
		}

		const start = stream.pos
		const style = tokenInlineRich(stream, state)
		if (!state.lineStyle) return style
		const emphasis = emphasisAt(state.emphasis ?? [], start)
		return emphasis ? `${state.lineStyle} ${emphasis}` : state.lineStyle
	},
})

export const kmlHighlightStyle = HighlightStyle.define([
	{ tag: tags.meta, class: 'cm-meta' },
	{ tag: tags.keyword, class: 'cm-keyword' },
	{ tag: tags.heading, class: 'cm-header' },
	{ tag: tags.list, class: 'cm-list' },
	{ tag: tags.quote, class: 'cm-quote' },
	{ tag: tags.contentSeparator, class: 'cm-hr' },
	{ tag: tags.tagName, class: 'cm-tag' },
	{ tag: tags.strong, class: 'cm-strong' },
	{ tag: tags.emphasis, class: 'cm-em' },
	{ tag: markTag, class: 'cm-mark' },
	{ tag: tags.link, class: 'cm-link' },
	{ tag: tags.url, class: 'cm-url' },
	{ tag: tags.string, class: 'cm-string' },
	{ tag: tags.special(tags.string), class: 'cm-string-special' },
	{ tag: tags.atom, class: 'cm-atom' },
	{ tag: tags.monospace, class: 'cm-code' },
	{ tag: tags.definition(tags.variableName), class: 'cm-def' },
	{ tag: tags.comment, class: 'cm-comment' },
	{ tag: tags.operator, class: 'cm-operator' },
	{ tag: tags.number, class: 'cm-number' },
])

export function kmlLanguage() {
	return new LanguageSupport(kmlStream)
}
