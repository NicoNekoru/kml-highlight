export type EmphasisKind = 'strong' | 'emphasis' | 'mark'

export interface EmphasisRange {
	kind: EmphasisKind
	from: number
	contentFrom: number
	contentTo: number
	to: number
}

const WIDTH: Record<EmphasisKind, number> = { strong: 2, emphasis: 1, mark: 2 }

interface OpenEmphasis {
	kind: EmphasisKind
	from: number
}

/**
 * Pairs `*`, `**`, `***` and `==` the way the KML compiler does
 * (`InlineBuilder` in `kml_wasm/src/inline.rs`). Feed it every delimiter run of
 * one text in order, leaving out escapes, code, math and links.
 *
 * The compiler rejects crossed or unclosed `*`. Here they stay open, so a
 * half-typed document can still be shown.
 */
export class EmphasisMatcher {
	private open: OpenEmphasis[] = []

	/** Start a new text. Emphasis does not cross into it. */
	reset(): void {
		this.open = []
	}

	/** `*` and `**` that have no partner yet. */
	get unclosed(): readonly OpenEmphasis[] {
		return this.open.filter((open) => open.kind !== 'mark')
	}

	/** A run of `*`. Returns the emphasis it closes. */
	stars(from: number, length: number): EmphasisRange[] {
		const closed: EmphasisRange[] = []
		const end = from + length
		for (let at = from; at < end; ) {
			const left = end - at
			const stars = this.unclosed
			const innermost = stars[stars.length - 1]?.kind
			// Close the innermost first. An even run cannot end in `*`.
			const closesItalic = innermost === 'emphasis' && left % 2 === 1
			const kind = left >= 2 && !closesItalic ? 'strong' : 'emphasis'
			const range = this.toggle(kind, at)
			if (range) closed.push(range)
			at += WIDTH[kind]
		}
		return closed
	}

	/**
	 * A run of `=`, with the characters around it (`''` at either end of the
	 * text). Only `==` next to the text it marks counts, and one that has no
	 * partner at its own level stays plain text.
	 */
	equals(
		from: number,
		length: number,
		before: string,
		after: string,
	): EmphasisRange[] {
		if (length !== WIDTH.mark) return []
		if (!this.isOpen('mark')) {
			if (isText(after)) this.open.push({ kind: 'mark', from })
			return []
		}
		const closes = this.innermost?.kind === 'mark' && isText(before)
		const range = closes ? this.close(from) : null
		return range ? [range] : []
	}

	private toggle(
		kind: Exclude<EmphasisKind, 'mark'>,
		at: number,
	): EmphasisRange | null {
		if (this.isOpen(kind)) {
			// Closing past a mark leaves that mark without a partner.
			if (this.innermost?.kind === 'mark') this.open.pop()
			const top = this.innermost
			const below = this.open[this.open.length - 2]
			// `***` opens both at once, so either may close first.
			if (
				top &&
				top.kind !== kind &&
				below?.kind === kind &&
				top.from === below.from + WIDTH[kind]
			) {
				below.kind = top.kind
				top.kind = kind
				top.from = below.from + WIDTH[below.kind]
			}
			if (this.innermost?.kind === kind) return this.close(at)
		}
		this.open.push({ kind, from: at })
		return null
	}

	private close(at: number): EmphasisRange | null {
		const open = this.open.pop()
		if (!open) return null
		const width = WIDTH[open.kind]
		return {
			kind: open.kind,
			from: open.from,
			contentFrom: open.from + width,
			contentTo: at,
			to: at + width,
		}
	}

	private get innermost(): OpenEmphasis | undefined {
		return this.open[this.open.length - 1]
	}

	private isOpen(kind: EmphasisKind): boolean {
		return this.open.some((open) => open.kind === kind)
	}
}

/** The compiler tests Unicode white space, which `\s` does not match exactly. */
function isText(character: string): boolean {
	return character !== '' && !/\p{White_Space}/u.test(character)
}
