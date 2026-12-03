# kml-highlight

Portable **syntax-highlighting assets** for Kernel ML (KML) documents: a **TextMate grammar** (editor-agnostic spec) and a **CodeMirror 6** stream highlighter.

## Layout

| Path | Role |
|------|------|
| `spec/kml.tmLanguage.json` | TextMate grammar (`source.kml`). Import from `kml-highlight/spec/kml.tmLanguage.json`. |
| `src/codemirror/` | `StreamLanguage` + `HighlightStyle` helpers. Import from `kml-highlight/codemirror`. |
| `src/emphasis.ts` | Pairs `*`, `**`, `***` and `==` the way the KML compiler does. No dependencies. Import from `kml-highlight/emphasis`. |

## Emphasis and highlights

The CodeMirror highlighter styles bold, italics and `==highlights==`, also inside headings and list items. A `==` without a partner, or one that crosses bold or italics, is plain text, as in the compiler. Highlights get the class `cm-mark`.

Two limits:

- It sees one line at a time, so emphasis that continues on the next line is not paired. Use `EmphasisMatcher` from `kml-highlight/emphasis` on the whole text if you need that.
- The TextMate grammar is an approximation: regular expressions cannot follow every way that bold, italics and highlights can nest.

## Peers

`@codemirror/language` and `@lezer/highlight` are **peerDependencies** so the host app controls versions and duplicate installs stay deduped (important for Vite + React).
