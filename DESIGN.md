---
name: WME AI Closures
description: A calm, WME-native panel for turning plain-English intent into reviewed road closures.
colors:
  accent-blue: "#1769e0"
  accent-tint: "#e8f0fe"
  accent-tint-soft: "#eef4fe"
  ink: "#202124"
  muted: "#5f6368"
  disabled: "#9aa0a6"
  success: "#188038"
  danger: "#b3261e"
  danger-text: "#a12622"
  closure-red: "#d93025"
  warning-text: "#8a4b00"
  warning-bg: "#fff4e5"
  warning-border: "#f0c36d"
  surface: "#ffffff"
  surface-alt: "#f5f7fa"
  surface-hover: "#edf1f5"
  border: "#d5d9df"
  border-input: "#b8bdc4"
  border-strong: "#c7ccd3"
  track: "#dfe3e8"
  scrim: "rgba(0,0,0,0.33)"
typography:
  headline:
    fontFamily: "sans-serif"
    fontSize: "16px"
    fontWeight: 700
    lineHeight: 1.4
  title:
    fontFamily: "sans-serif"
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.4
  label:
    fontFamily: "sans-serif"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.4
  caption:
    fontFamily: "sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.4
  micro:
    fontFamily: "sans-serif"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.4
rounded:
  none: "0"
  sm: "4px"
  md: "5px"
  lg: "8px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "6px"
  md: "8px"
  lg: "10px"
  xl: "12px"
components:
  button-primary:
    backgroundColor: "{colors.accent-blue}"
    textColor: "{colors.surface}"
    rounded: "{rounded.sm}"
    padding: "8px 11px"
  button-secondary:
    backgroundColor: "{colors.muted}"
    textColor: "{colors.surface}"
    rounded: "{rounded.sm}"
    padding: "8px 11px"
  button-success:
    backgroundColor: "{colors.success}"
    textColor: "{colors.surface}"
    rounded: "{rounded.sm}"
    padding: "8px 11px"
  button-danger:
    backgroundColor: "{colors.danger}"
    textColor: "{colors.surface}"
    rounded: "{rounded.sm}"
    padding: "7px 10px"
  tab-button:
    backgroundColor: "transparent"
    textColor: "{colors.muted}"
    rounded: "{rounded.none}"
  tab-button-active:
    backgroundColor: "transparent"
    textColor: "{colors.accent-blue}"
    rounded: "{rounded.none}"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "7px"
  group-item:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "7px 9px"
  group-item-selected:
    backgroundColor: "{colors.accent-tint-soft}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "7px 9px"
  stage-header:
    backgroundColor: "{colors.surface-alt}"
    textColor: "{colors.ink}"
    rounded: "{rounded.none}"
    padding: "9px 10px"
---

# Design System: WME AI Closures

## Overview

**Creative North Star: "The Quiet Assistant"**

WME AI Closures lives inside someone else's cockpit — the Waze Map Editor — while
the editor is mid-task on the live map. So its whole job, visually, is to help
without competing. The panel is calm and restrained: it says one thing loudly at a
time, keeps every other element neutral, and only steps forward when the editor
needs it. It is a helper that waits, not a product that performs.

Calm does not mean spacious. This is a dense operator's tool: 13px text, tight
6–12px rhythm, flat bordered cards, controls stacked full-width. The quiet comes
from restraint in *emphasis*, not from empty space — a single WME-blue accent
marks the active path, semantic color appears only where it carries meaning
(create, destructive, warning), and everything else settles into editor gray. The
result reads as precise and utilitarian: information-dense, unfussy, legible
under time pressure, with no decoration that isn't doing a job.

The look defaults to WME-native so editors trust an installed userscript that
feels first-party. That fidelity is a strong default rather than a cage: a light,
deliberate brand accent is allowed where it genuinely helps, as long as it never
fights the surrounding editor chrome.

**Key Characteristics:**
- Calm by default; exactly one loud voice (WME-blue) per region.
- Dense but never noisy — restraint lives in emphasis, not whitespace.
- Flat and embedded; depth only when a surface truly floats above the map.
- Semantic color is meaning, never decoration.
- WME-native first; distinct identity only as a subtle, deliberate accent.

## Colors

A near-monochrome editor palette of grays and white, carrying a single blue accent
and a small, disciplined set of semantic signals.

### Primary
- **WME Signal Blue** (#1769e0): The one loud voice. Primary action buttons, the
  active tab underline, the progress fill, and the selected-item left border. It
  marks the active path through the workflow and nothing else.
- **Signal Tint** (#e8f0fe): Pale blue wash behind a hovered or selected proposal
  button — presence without weight.
- **Signal Tint Soft** (#eef4fe): The even softer selected-state fill on group /
  corridor items, paired with the blue left border.

### Secondary
- **Go Green** (#188038): Reserved for the affirmative "use / create MTE" action,
  the one place a non-blue button earns its own color.

### Tertiary
- **Stop Red** (#b3261e): Destructive actions (delete / discard) in the review
  editor.
- **Rejected Red** (#a12622): Text color for rejected proposals and inline errors.
- **Closure Red** (#d93025): The map-marker swatch that represents a closure on
  the Closure Map legend.
- **Caution Amber** (text #8a4b00 on #fff4e5 with #f0c36d border): The
  regenerate/lost-edits warning banner.

### Neutral
- **Editor Ink** (#202124): Primary text across panel, editor, and modal.
- **Slate Gray** (#5f6368): Secondary text, hints, and the neutral secondary
  button fill — the quiet workhorse.
- **Disabled Gray** (#9aa0a6): Disabled tab and control text.
- **Panel White** (#ffffff): The base surface for the panel body, cards, editor,
  and modal.
- **Cool Mist** (#f5f7fa): Stage headers and detail blocks — a faint recess that
  separates a header or aside from the white body.
- **Mist Hover** (#edf1f5): Stage-header hover.
- **Divider Gray** (#d5d9df), **Input Gray** (#b8bdc4), **Frame Gray** (#c7ccd3):
  The border family — hairline dividers, input strokes, and the heavier frame
  around floating surfaces, respectively.
- **Track Gray** (#dfe3e8): The unfilled progress track.
- **Scrim** (rgba(0,0,0,0.33)): The dimming layer behind the description modal.

### Named Rules
**The One Loud Voice Rule.** WME Signal Blue is the only accent hue, and it marks
just the active/selected path and the primary action — aim for a single blue
emphasis per visible region. Its scarcity is what makes the panel feel calm.

**The Meaningful Color Rule.** Green, red, and amber appear only where they carry
their literal meaning (create, destroy, warn). No color is used for decoration or
mere variety.

## Typography

**Body Font:** system `sans-serif` (inherits WME's editor font stack)

**Character:** There is one font — the platform sans-serif — sized at 13px/1.4 to
sit flush with WME's own UI. Hierarchy comes from weight and color, not from a
type-design flourish. This is deliberately anonymous type: it should read as part
of the editor, not as a brand.

### Hierarchy
- **Headline** (700, 16px, 1.4): The panel's `h2` title and the review editor's
  banner. The single strongest text on screen.
- **Title** (600, 14–15px, 1.4): Section headings inside the Closure Map review
  (`map-review h3`, description modal `h3`).
- **Body** (400, 13px, 1.4): Default text everywhere — the base unit of the whole
  system.
- **Label** (600, 13px, 1.4): Form labels and stage titles. Emphasis by weight,
  same size as body.
- **Caption** (400, 12px, 1.4): Hints, warnings, status lines, and the `.hint`
  metadata under a proposal (including the fuzzy-match badge).
- **Micro** (400, 11px, 1.4): Progress labels, the legend, and the description
  tooltip — the smallest carriers of secondary detail.

### Named Rules
**The 13px Rule.** Body stays 13px/1.4 to match WME chrome. Never enlarge text to
create emphasis — reach for weight 600 and the Ink/Slate contrast instead. Only
the headline (16px) and section titles (14–15px) step up, and only as structural
headings.

## Layout

A single-column, full-width stack sized for WME's left editor sidebar. The docked
panel (`.wme-ai-closures`) uses `box-sizing: border-box`, 12px padding, and 13px
body rhythm; controls, textareas, and selects all span 100% width. Vertical
spacing is tight and consistent: ~4px between a label and its field, ~6–8px gaps
inside flex rows, ~9–12px between stacked cards and stages.

The workflow is organized two ways: a **tab bar** (equal-width `flex: 1` tabs with
a bottom-border underline) switches between workflow areas, and **collapsible
stages** (bordered cards with a caret + title + inline progress header) sequence
the steps within. The Closure Map review surface (`.waic-editor`) breaks out of
the sidebar as a centered floating card over the map: `max-width: 620px`,
`min-width: 420px`, horizontally centered (`left: 50%; transform:
translateX(-50%)`), with a `.fallback` fixed-position variant. The description
editor (`.waic-description-popup`) is a centered modal, `max-width: 520px`,
`width: calc(100% - 30px)`, over a full-viewport scrim.

Density is the default; there is no responsive breakpoint system because the host
sidebar owns the outer width. The panel simply fills it.

## Elevation & Depth

The system is flat by default and conveys depth through borders and faint tonal
recesses (Cool Mist headers, hairline dividers), not shadow. Shadow is reserved
exclusively for surfaces that genuinely float above the map.

### Shadow Vocabulary
- **Floating editor** (`box-shadow: 0 3px 14px rgba(0,0,0,0.27)`): The Closure Map
  review card hovering over the map.
- **Modal** (`box-shadow: 0 5px 20px rgba(0,0,0,0.33)`): The description-editor
  popup above its scrim.
- **Fallback float** (`box-shadow: 0 2px 10px rgba(0,0,0,0.33)`): The
  fixed-position fallback panel.

### Named Rules
**The Flat-Embedded Rule.** The docked panel and every inline card are flat —
1px borders and tonal recesses only. A shadow means "this surface has physically
lifted off the map." If it isn't floating, it has no shadow.

## Shapes

Gently rounded, restrained geometry. The corner scale is small and purposeful:
4px on the everyday controls (buttons, inputs, proposal cards), 5px on collapsible
stages, and 8px on the floating editor and modal — the more a surface lifts, the
softer its corner. The progress track is a full 999px pill. Tabs are the one
deliberately square element (`border-radius: 0`): they carry a 3px bottom-border
underline instead of a rounded fill, so the active tab reads as an underlined word
rather than a button. Borders are uniformly 1px hairlines; the only heavier stroke
is the 3px left border that flags a selected item.

## Components

### Buttons
- **Shape:** 4px radius (`{rounded.sm}`), no border, white text, ~8px 11px padding.
- **Primary:** WME Signal Blue (#1769e0) — the default action.
- **Secondary:** Slate Gray (#5f6368) via `.secondary`.
- **Success:** Go Green (#188038) via `.use-generated-mte`, for create/use-MTE.
- **Danger:** Stop Red (#b3261e) via `.danger`, in the review editor.
- **Disabled:** `opacity: .45–.6`, `cursor: wait`/`default` — no color change.
- **State:** buttons currently have no distinct hover fill; interactivity reads
  from cursor and the disabled treatment. If a hover is ever added, keep it a
  subtle tint, not a hue change.

### Tabs
- **Shape:** square (`border-radius: 0`), transparent background, equal width
  (`flex: 1`), weight 600.
- **Default:** Slate Gray text, transparent bottom border.
- **Active:** WME Signal Blue text with a 3px blue bottom-border underline.
- **Disabled:** Disabled Gray text, `cursor: not-allowed`.

### Cards / Containers
- **Stages:** 5px-radius bordered card (#d5d9df); Cool Mist (#f5f7fa) header with
  caret + title + inline progress, hover to #edf1f5; body hides when `.collapsed`.
- **Group / corridor items:** white 4px-radius card, 1px #d0d4da border, a 3px
  transparent left border that turns WME blue when `.selected` over a soft
  #eef4fe fill; hover deepens the border to #9aa0a6.
- **Internal padding:** 7–10px; card gaps 6px.

### Inputs / Fields
- **Style:** 1px Input Gray (#b8bdc4) stroke, 4px radius, 7px padding, full width;
  textareas `resize: vertical` with a min-height.
- **Focus / Error / Disabled:** no custom focus ring today (host default); error
  is communicated by Rejected-Red text and warning banners, not field styling.

### Progress
- **Track:** Track Gray (#dfe3e8) 999px pill, 5px tall.
- **Fill:** WME Signal Blue, `transition: width .2s ease`.

### Signature: The Closure Map Review Editor (`.waic-editor`)
The defining custom surface — a floating card centered over the map where the
proposed closures become interactive for review. White, 8px radius, Frame-Gray
border, floating shadow, with its own tab bar (Valid / Rejected), collapsible
corridor cards, a color legend (Closure-Red swatch), a detail block on Cool Mist,
and a `desc-chip` that reveals the full description in a dark tooltip on hover.
This is where "the editor approves before the map changes" becomes visible.

### Fuzzy-match badge
A `.hint`-styled caption (`≈ query → matched`) appended after a proposal's range
text, flagging a smart road-name match for review. It rides the caption tier
(12px, Slate Gray) — visible, never loud.

## Do's and Don'ts

### Do:
- **Do** keep base text at 13px/1.4 system `sans-serif` so the panel reads as part
  of WME.
- **Do** reserve WME Signal Blue (#1769e0) for the primary action, the active tab
  underline, the progress fill, and the selected item — roughly one blue emphasis
  per region.
- **Do** express selection and state with borders and pale tints (3px blue left
  border over #eef4fe), not saturated fills.
- **Do** keep the docked panel and inline cards flat (1px borders, Cool Mist
  recesses); add shadow only to surfaces that float over the map.
- **Do** use semantic button color by meaning: blue = primary, gray = secondary,
  green = create/use MTE, red = destructive.
- **Do** default to WME-native styling; introduce a distinct brand accent only as
  a subtle, deliberate touch that does not fight the editor chrome.

### Don't:
- **Don't** add a second competing accent hue — blue is the only accent.
- **Don't** enlarge font size for emphasis; use weight 600 and Ink/Slate contrast.
- **Don't** put shadows on the docked panel or inline cards.
- **Don't** let color decorate — green, red, and amber must each carry their
  literal meaning.
- **Don't** loosen the dense rhythm into generic card-and-whitespace layout; quiet
  here means low visual noise, not empty space.
