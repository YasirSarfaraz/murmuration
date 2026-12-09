# Design system

Murmuration is a tool people keep open all day while agents work. The interface has one job: make it obvious, at a glance,
**who is doing what, what is waiting for you, and what happened**. Everything below serves that.

Tokens live in `apps/desktop/src/renderer/src/styles.css`; components in `components/ui.tsx` and `components/bento.tsx`.

## Principles

1. **Real data only.** No placeholder charts, fake activity or simulated quota. An empty state says what will appear and
   when (see the Dashboard and the Usage page).
2. **Operate, don't perform.** Screens that are opened many times a day do not replay entrance choreography: the bento
   intro runs once per launch, then trays appear instantly.
3. **One signature move.** The agent signal map (below) is the only decorative motion in steady state, and it is
   driven by real traffic.
4. **Say what is not possible.** Unsupported features are shown as unavailable with the reason (for example "Antigravity:
   one account only", "This agent does not accept images"), never hidden or faked.
5. **Accessible by default.** Contrast, names and keyboard access are checked automatically in the E2E suite in both
   themes.

## Color

Two themes (`:root` light, `.dark`), same roles:

| Role | Light | Dark | Use |
|---|---|---|---|
| `--bg` / `--tray` / `--panel` / `--panel-2` | `#f7f7f5` / `#eeeeea` / `#ffffff` / `#f2f2ef` | `#0b0b0d` / `#141417` / `#1b1b1f` / `#222227` | page, bento trays, cards inside trays, inset rows |
| `--card-dark` | `#0f0f12` | `#0e1428` | the one emphasis card per screen |
| `--fg` / `--fg-muted` / `--fg-faint` | `#141416` / `#5c5c58` / `#696964` | `#f2f2ef` / `#a3a39e` / `#8e8e93` | text; muted and faint still meet 4.5:1 on every surface |
| `--accent` | `#2b54ea` | `#6b8cff` | links, selection, focus, text in accent |
| `--accent-strong` | `#2f5bff` | `#3355e8` | filled buttons and switches (white text on top) |
| `--success` / `--warn` / `--danger` | `#0b7558` / `#9a5b00` / `#c4262c` | `#2dbe8c` / `#e5a13a` / `#f0616a` | status text, badges, dots; each has a `-soft` tint for backgrounds |

**Agent colors** identify providers (Claude, Codex, Antigravity, …). They are used at full strength for dots, rings,
edges and tints. Text in an agent's color uses `.agent-ink` (set `--agent`): darkened in the light theme so it stays
readable, unchanged in the dark theme.

## Type

Inter Variable for UI, JetBrains Mono Variable for code, paths and ids. Sizes are small and dense, as in an IDE:
11–13.5 px for UI text, 17–18 px for card numbers, 40–44 px for the one headline number of a screen. Numbers use
tabular figures (`.numeral`); changing counts roll digit by digit (`Roll`).

## Layout

A 12-column **bento grid** (`Bento`, `Tray`; 56 px rows, 10 px gaps): trays (`--radius-tray`, 22 px) hold cards
(`InnerCard`, `.card`; `--radius-card`, 14 px), with soft shadows (`--shadow-card`, `--shadow-tray`). One dark emphasis tray per screen at most.
Status is shown with full borders and tints, never with a one-sided accent bar.

## Motion

| Token / rule | Value |
|---|---|
| `--ease-out` | `cubic-bezier(0.23, 1, 0.32, 1)`: entrances, presses, popovers |
| `--ease-in-out` | `cubic-bezier(0.77, 0, 0.175, 1)`: things moving on screen |
| Press feedback | `scale(0.97)` over 160 ms on every pressable element |
| UI transitions | 150–250 ms; menus grow from their trigger (Radix transform origin); modals ≤ 280 ms, centered |
| Never | animating keyboard-initiated actions; `scale(0)` entrances; `transition: all` |
| Reduced motion | movement removed; short opacity fades kept so changes are still noticeable |

## The signature: agent signal map

`components/SignalMap.tsx`, on the Dashboard (most active session) and in each session's **Agent traffic** view.

- **Nodes:** "You" at the top, agents along a shallow arc in participant order. Labels show the handle ("reviewer")
  and, in the wide view, the provider and account underneath; the full name is in the tooltip and the accessible label.
- **Edges:** one per direction that carried messages, curved to its own side so A→B and B→A stay distinct; stroke
  width grows with message count; color is the sender's.
- **Pulses:** only for work in flight (a consultation, delegation or review not yet finished): a dot travels from
  requester to assignee and the assignee's ring breathes. With reduced motion the dot is static.
- **Truth:** built only from the session's timeline and tasks. The SVG has `role="img"` and an `aria-label` that lists
  every edge in words.
- The map is laid out in the container's real pixels (not a scaled viewBox), so labels stay 11 px in a small tray.

## Components and states

- **Buttons:** primary (filled, `--accent-strong`), subtle, ghost; `IconButton` always has a label (tooltip and
  `aria-label`).
- **Switches** always have a name: their visible label, or `ariaLabel` when they stand alone.
- **Tabs** are a real `tablist` (arrow keys move between tabs).
- **Loading:** skeletons shaped like the content, not spinners in the middle of cards.
- **Icons:** lucide icons only, no emoji as icons.
- **Long lists that scroll** are focusable (`tabIndex={0}` with a visible focus ring) so they can be scrolled with
  the keyboard.

## Accessibility checks

`tests/e2e/app.e2e.ts` runs axe-core (WCAG 2 A and AA) on the dashboard, agents, workflows, tools, usage, code review
and session views, in **both themes**, and fails on any serious or critical violation. A manual screen-reader review
is still to be done (see ROADMAP.md).
