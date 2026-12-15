# @lkup/ui

Andon-board design tokens, the two self-hosted fonts and a small set of React 19 components for
the LineKeeper Up web app (plan 5.1). Plain CSS with BEM-style `ui-*` classes; no Tailwind, no CSS-in-JS.

## Use

```ts
// once, in the app entry
import "@lkup/ui/styles.css"; // fonts + tokens + base (reset, type scale, helpers)
import "@lkup/ui/print.css"; // optional: print skeleton (label sheets, plan 5.8)

import { AppShell, Board, Cell, Lamp, StatusBadge, Button, Field, Input, Select, Textarea,
  PageHeader, EmptyState, DataTable } from "@lkup/ui";
```

Components import their own stylesheet, so nothing else is needed. Every visible string is passed
in by the caller (translated with lingui in `apps/web`); the package has no text of its own.

## Tokens

`src/tokens.css` is a port of `../site/site/styles.css` (`:root` = the wall, the board-object
scope = dark). The **CSS variable names are the site's**, so the site's DESIGN.md rules apply
unchanged. Two surfaces share one set of names: `:root` is the light wall; `.on-board` swaps in the
dark board values (the `<Board>` component adds it). Make a surface dark only by scope, never by
painting `board-black` by hand.

| DESIGN.md role | CSS variable | Wall (`:root`) | Board (`.on-board`) |
|---|---|---|---|
| wall / board-black | `--bg` | `#ebeae6` | `#0e0f11` |
| wall-raised / board-raised | `--bg-2` | `#f6f5f2` | `#141517` |
| wall-white / board-inset | `--bg-3` | `#ffffff` | `#1a1c1f` |
| wall-relief / board-relief | `--bg-4` | `#d9d8d2` | `#232529` |
| ink / led-white | `--ink` | `#121317` | `#f2f2ee` |
| ink-dim / led-dim | `--ink-2` | `#3f4146` | `#c9cbc6` |
| ink-muted / led-muted | `--muted` | `#5f625e` | `#8f928e` |
| hairline 1 / 2 / 3 | `--line`, `--line-2`, `--line-3` | ink at 10 / 18 / 34 % | white at 10 / 20 / 36 % |
| run, run-lit, run-edge, run-ink | `--run`, `--run-lit`, `--run-edge`, `--run-ink` | `#3be37f`, `#57ea92`, `#1f8a4c`, `#052a14` | same |
| run-text | `--run-text` | `#0b6d35` | → `--run` |
| stop, stop-text, stop-ink | `--stop`, `--stop-text`, `--stop-ink` | `#ff5f52`, `#c4271c`, `#2b0a07` | `--stop-text` → `--stop` |
| warn, warn-text, warn-ink | `--warn`, `--warn-text`, `--warn-ink` | `#ffb648`, `#8a5200`, `#2a1800` | `--warn-text` → `--warn` |
| radii: button / control / lg / xl | `--r-button`, `--r`, `--r-lg`, `--r-xl` | 2 / 4 / 6 / 8 px | same |
| overlay lift, pushbutton bevels | `--shadow`, `--bevel`, `--bevel-ghost`, `--bevel-pressed` | | dark `--shadow` |
| overlays | `--scrim`, `--lift`, `--lift-up`, `--pop`, `--mark` | | same |
| font stacks | `--font`, `--display`, `--mono` | Archivo / Archivo / JetBrains Mono | same |
| type scale | `--type-{display,headline,title,value,body,label,pushbutton,mono}-*` | per DESIGN.md `typography` | same |
| layout | `--wrap`, `--nav-h`, `--gutter`, `--gutter-wide` | 1280 px, 56 px, 16 / 28 px | same |

Additions over the site: `--stop-*` / `--warn-*` lit, edge and ink variants (the site only has
them for run), the named bevels, the `--type-*` scale, `--gutter`. The site's legacy aliases
(`--accent`, `--ok`, `--bad`, `--surface`, `--card-ink`) are intentionally absent.

Overlay tokens: `--scrim` (the dimmed page behind a dialog or sheet), `--lift` / `--lift-up` (the
shadow of a dialog / a bottom sheet), `--pop` (a small popover), `--mark` (a search hit). The lamp
`*-wash` / `*-ring` tints are `color-mix()` of the lamp, so they follow the lamps below.

### Appearance (themes)

Settings → Appearance in the app picks one per device; `apps/web/src/lib/theme.ts` sets the
attributes on `<html>` (and `index.html` repeats it before the first paint).

| Attribute on `<html>` | What changes |
|---|---|
| none | the light wall — the default and what Reset returns to |
| `data-theme="dark"` | a graphite wall (`--bg` `#1c1d20` …), light ink, white hairlines; lamp text = the lamp; the board stays darker than the wall |
| `data-theme="auto"` | the dark values while `prefers-color-scheme: dark`, else the wall |
| `data-theme="contrast"` | white wall, black ink, heavy hairlines, lamp text at 7:1 (AAA); the board's dim ink brightened |
| `data-lamps="cvd"` | run → azure `#36b0ff`, stop → vermilion `#f2601f` (with their lit, edge, ink, text), warn unchanged — apart for red–green color blindness |

A theme moves surfaces, ink, hairlines and lamp text only. The lamp hues move only with
`data-lamps="cvd"`, never to a free color and never to a fourth hue. Themes are `@media screen`:
printouts keep the wall. `src/tokens.test.ts` computes the WCAG contrast of every text token on
every surface in every combination (4.5:1, high contrast 7:1, words on lamp buttons 4.5:1) and
checks that `auto` equals `dark`; `apps/web/src/__tests__/color-literals.test.ts` fails on a new
color literal outside `tokens.css`.

Rules worth repeating (from DESIGN.md): three lamps are the only color; a lamp hue used as text
on the wall uses its `*-text` token; cells, tables and cards have radius 0, pushbuttons 2 px,
controls 4 px; board labels sit below a heading, never above; changing numbers are tabular.

## Fonts

`fonts/` holds the latin subsets copied from the site: Archivo (variable `wght` 100–900 and
`wdth` 62–125 %) and JetBrains Mono (variable `wght` 100–800). `src/fonts.css` declares both with
`font-display: swap`; Vite hashes and emits them under `dist/assets/`.

## Components

| Component | What it is |
|---|---|
| `AppShell` | top rail (brand, nav, actions) on the board, the wall for content, a board footer strip; nav becomes a sideways-scrolling row under the brand below 900 px |
| `CountBadge` | a small red count pill (unread notifications, contracts §25); `AppShell` puts one on the phone's "More" tab through `moreBadge` / `moreBadgeLabel`, the app one beside the Notifications link |
| `Board`, `Cell` | a matte panel of hairline cells (`tone="board"` dark by default, `tone="wall"` light); cells take `label`, `value`, `note`, `raised`, `span` |
| `Lamp` | 10 px lamp: `state` run / stop / warn, `lit` (default) or dim, `blink`; decorative unless `label` is given |
| `StatusBadge` | lamp + state word colored with the `*-text` token |
| `Button` | pushbutton: `variant` primary / secondary / danger, `size` md / sm, `block` |
| `Field`, `Input`, `Select`, `Textarea` | labeled form row and the styled native controls (`invalid` sets `aria-invalid`) |
| `PageHeader` | h1, optional board label under it, one-line description, actions |
| `EmptyState` | a raised hairline cell with title, description and an action |
| `DataTable` | headers + rows with a horizontal-scroll wrapper; columns take `render`, `align`, `mono` |

Helpers in `base.css`: `.ui-label`, `.ui-mono`, `.ui-num`, `.ui-muted`, `.ui-wrap`,
`.ui-visually-hidden`, `.ui-display` / `.ui-headline` / `.ui-title` / `.ui-value`.

## Print

`src/print.css` is only the skeleton for plan 5.8: `@page` defaults, hidden chrome under
`@media print`, and grids for Avery L7160 / 5160 sheets and 50 × 25 mm roll labels
(`.ui-print-labels--*`, `.ui-print-label`). Label content comes with phase 2a.

## Tests

```sh
bun run --filter @lkup/ui test      # vitest + @testing-library/react in jsdom
bun run --filter @lkup/ui typecheck
```
