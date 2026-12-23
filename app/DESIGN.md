---
name: HaulBook
description: Trucking back office and driver app, from booked load to paid invoice.
colors:
  paper: "#F4F2EE"
  card-white: "#FFFFFF"
  paper-shade: "#EFECE6"
  ink: "#16181D"
  ink-soft: "#4A4F59"
  ink-quiet: "#666B74"
  hairline: "#E2DED6"
  safety-orange: "#E8590C"
  safety-orange-strong: "#CC4E0B"
  safety-orange-ink: "#B74609"
  orange-wash: "#FDE9DD"
  cab-navy: "#1B2A41"
  go-green: "#1C7C44"
  green-wash: "#E1F3E8"
  caution-amber: "#966319"
  amber-wash: "#FBF0D9"
  stop-red: "#C2362B"
  red-wash: "#FBE3E0"
  info-blue: "#2457C5"
  blue-wash: "#E2EAFB"
  switch-off: "#8C877D"
typography:
  display:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
    fontSize: "30px"
    fontWeight: 800
    letterSpacing: "-0.6px"
  headline:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
    fontSize: "22px"
    fontWeight: 700
    letterSpacing: "-0.3px"
  title:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
    fontSize: "17px"
    fontWeight: 700
  body:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: "21px"
  secondary:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: "18px"
  section-label:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
    fontSize: "12px"
    fontWeight: 700
    letterSpacing: "0.8px"
  tag:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
    fontSize: "12px"
    fontWeight: 700
  pickup-number:
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
    fontSize: "30px"
    fontWeight: 800
    letterSpacing: "1.5px"
    fontFeature: "tnum"
rounded:
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "22px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
components:
  button-primary:
    backgroundColor: "{colors.safety-orange-strong}"
    textColor: "{colors.card-white}"
    rounded: "{rounded.md}"
    height: "50px"
    padding: "0 18px"
  button-primary-small:
    backgroundColor: "{colors.safety-orange-strong}"
    textColor: "{colors.card-white}"
    rounded: "10px"
    height: "38px"
    padding: "0 12px"
  button-dark:
    backgroundColor: "{colors.cab-navy}"
    textColor: "{colors.card-white}"
    rounded: "{rounded.md}"
    height: "50px"
  button-secondary:
    backgroundColor: "{colors.card-white}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "50px"
  button-ghost:
    textColor: "{colors.safety-orange-ink}"
    rounded: "{rounded.md}"
  card:
    backgroundColor: "{colors.card-white}"
    rounded: "{rounded.lg}"
    padding: "14px"
  chip:
    backgroundColor: "{colors.card-white}"
    textColor: "{colors.ink-soft}"
    rounded: "{rounded.pill}"
    padding: "9px 12px"
  chip-selected:
    backgroundColor: "{colors.cab-navy}"
    textColor: "{colors.card-white}"
    rounded: "{rounded.pill}"
  input:
    backgroundColor: "{colors.card-white}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "48px"
    padding: "0 12px"
  tag:
    rounded: "{rounded.pill}"
    padding: "3px 8px"
    typography: "{typography.tag}"
  pickup-number-card:
    backgroundColor: "{colors.cab-navy}"
    textColor: "{colors.card-white}"
    rounded: "{rounded.lg}"
    padding: "14px"
---

# Design System: HaulBook

## Overview

**Creative North Star: "The Dispatch Clipboard"**

HaulBook looks like a well-kept dispatch clipboard: a warm paper surface with crisp white forms clipped to it, filled in with plain dark ink. Every screen is a form or a list a carrier already knows (a load sheet, an invoice packet, a week board), so the design never asks for attention it hasn't earned. Safety orange is the highlighter: it marks the one thing to do next, and nothing else.

The office uses it at a desk all day, so it stays calm and dense enough to scan. Drivers use it in a cab, often gloved or in a hurry, so their screens get bigger type, one primary button and the pickup number in letters you can read at arm's length. Both are the same clipboard: same paper, same ink, same orange.

It is not a glossy SaaS dashboard: no gradients, no glass, no hero metrics with sparklines, no decorative illustration. Numbers that matter (money, miles, counts) are shown plainly and lined up.

**Key Characteristics:**
- Warm paper background, white cards with hairline borders, flat.
- Dark ink text in three strengths; secondary text still reads at 4.5:1.
- Safety orange only for the next action, the current place and live status; navy for the sidebar, selected chips and the driver's pickup-number card.
- Status in four plain colours (green done, amber needs you, red blocked, blue info), always with words.
- Money first: totals in the headline, tabular numerals, one number per tile.

## Colors

A warm neutral paper with dark ink, one safety-orange highlighter, cab navy for structure and four status colours.

### Primary
- **Safety Orange** (#E8590C): the highlighter for non-text marks: map pins, progress bars, selected outlines, icons, the active setup step, today's column on the board. Passes 3:1 as a mark; never used for text or as a fill behind white text.
- **Safety Orange Strong** (#CC4E0B): filled controls with white text: the primary button, "Book a load", the Today "+" button, the sidebar's active count. White on it is 4.5:1.
- **Safety Orange Ink** (#B74609): orange words: links like "Week" and "Open inbox", ghost buttons, the active tab label. 4.8:1 on paper, 5.4:1 on white.
- **Orange Wash** (#FDE9DD): soft backgrounds behind orange icons and the tour's icon disc.

### Secondary
- **Cab Navy** (#1B2A41): the office sidebar, selected chips and day cells, the driver's pickup-number card, the "dark" button (e.g. "Loaded, I've picked up").

### Status
- **Go Green** (#1C7C44) on **Green Wash** (#E1F3E8): done, ready, paid, connected, switch on.
- **Caution Amber** (#966319) on **Amber Wash** (#FBF0D9): needs you, waiting, to review.
- **Stop Red** (#C2362B) on **Red Wash** (#FBE3E0): blocked, missing, overdue, misses window.
- **Info Blue** (#2457C5) on **Blue Wash** (#E2EAFB): information, sample data, stopped (on the map).

### Neutral
- **Paper** (#F4F2EE): every screen's background.
- **Card White** (#FFFFFF): cards, inputs, rows, the tab bar.
- **Paper Shade** (#EFECE6): segmented-control tracks, empty icon discs, the off state behind zero counts.
- **Ink** (#16181D): headings, body text, numbers.
- **Ink Soft** (#4A4F59): field labels, chip text, secondary body.
- **Ink Quiet** (#666B74): secondary lines, section labels, timestamps, inactive icons. 4.8:1 on paper.
- **Hairline** (#E2DED6): card borders, row dividers, progress tracks.
- **Switch Off** (#8C877D): the track of an off switch (3.6:1, so the control reads as a control).

### Named Rules
**The Highlighter Rule.** Safety orange marks the single next action or the current place. If two orange things compete on one screen, one of them is wrong.

**The Three Oranges Rule.** Bright orange for marks, strong orange for fills behind white text, ink orange for words. Never put white text on bright orange or orange text in bright orange.

**The Words-With-Colour Rule.** A status colour never stands alone: every tag, banner and dot carries a word ("Missing", "Not updating", "Ready to send").

## Typography

**Font:** the platform's own sans (San Francisco on iPhone, Roboto on Android, the system UI font on the web). It keeps the driver app feeling native and the office fast to read. No display face.

### Hierarchy
- **Display** (800, 30px, -0.6px tracking): one per screen, the screen name ("Today", "Billing").
- **Headline** (700, 22px, -0.3px): section heads inside a screen, card titles in the side panel, money totals.
- **Title** (700, 17px): card titles and the driver's next appointment line (22px, 800 on the trip screen).
- **Body** (400, 15px, 21px line): rows, descriptions, form values (inputs are 16px so phones don't zoom).
- **Secondary** (400, 13px, 18px line, Ink Quiet): the line under a title: route, broker, time, "2 left · about 4 min".
- **Section Label** (700, 12px, uppercase, 0.8px tracking, Ink Quiet): section titles like "TODAY'S PICKUPS AND DELIVERIES". These are the section heading, never a label above another heading.
- **Tag** (700, 12px): status pills.
- **Pickup Number** (800, 30px, 1.5px tracking, tabular): the driver's pickup number on the navy card.

### Named Rules
**The One-Number Rule.** A stat tile shows one number big (the dollars or the count), and the rest goes in its label. "$4,760 / 2 ready to invoice", never "2 · $4,760".

**The Tabular Money Rule.** Money, miles and counts that line up in tiles, headers and totals use tabular numerals.

**The 11px Floor.** Nothing is smaller than 11px (tab labels, progress-bar labels, board day totals).

## Layout

Phones: one column, 16px screen padding, 12px between blocks, a bottom tab bar (office: Today, Inbox, Loads, Billing, Settings; driver: My loads, Pay) and one footer button for the main action. The Feedback link sits at the top of each tab's content, in the page flow, never floating over it.

Wide screens (900px and up): the office switches to a 248px navy sidebar plus content pages up to about 1,100px, with split panes where a list and its detail belong together (Document inbox, Billing's packet panel at 480px, Map with its list).

Spacing comes from a 4px step (4, 8, 12, 16, 24). Groups are tight (8px inside a card), blocks are separated by 12px, and sections get more room above their label than below it.

## Elevation & Depth

Flat. Depth comes from tone (white cards on warm paper) and hairline borders, not shadows. Shadows exist only on small things that physically sit on top of something else:

- **Segmented thumb:** `0 1px 3px rgba(0,0,0,0.08)`: the selected option in a segmented control.
- **Switch knob:** `0 1px 2px rgba(0,0,0,0.18)`.
- **Paper thumbnail:** `0 2px 4px rgba(0,0,0,0.06)`: scanned pages, so they read as paper.
- **Side panel:** soft `0 0 24px rgba(0,0,0,0.15)` on its leading edge, with a 28% ink backdrop.

### Named Rules
**The Flat Clipboard Rule.** Cards don't float. If something needs to stand out, give it a border, a wash or a word, not a shadow.

## Shapes

Gently rounded, never pill-shaped containers. Cards 16px, buttons, inputs and banners 12px (small buttons 10px), checkboxes 7px, scanned-paper thumbnails 4px. Pills (999px) are only for tags, chips and count badges. Borders are hairline (Hairline colour); a selected item gets a 2px Safety Orange border instead of a coloured side bar.

## Components

### Buttons
Big, plain and labelled with the action ("Send 3 packets · $9,840", "I'm at the shipper").
- **Primary:** Safety Orange Strong fill, white 16px bold text, 50px tall, 12px radius; small is 38px, 14px text. One per screen area.
- **Dark:** Cab Navy fill, for a primary step that isn't money (the driver's "Loaded, I've picked up").
- **Secondary:** white with a hairline border, ink text.
- **Ghost:** no fill, Safety Orange Ink text.
- **Danger:** white with a hairline border, Stop Red text ("Reject").
- **States:** pressed dims to 85%; disabled at reduced opacity, but when something must happen first, show what instead of a disabled button ("Pick a load on the right to accept"). Loading shows a spinner in place of the icon. Keyboard focus on the web shows a 2px Safety Orange ring, 2px offset.

### Chips and filters
Pill chips with a hairline border; selected is Cab Navy with white text. Filter chips carry counts ("Moving 1", "On load 1") so the legend is also the filter.

### Cards and rows
White, 16px radius, hairline border, 14px padding. Rows inside a card are separated by hairlines, 13px vertical padding, with a trailing chevron when the row opens something.

### Inputs
White, hairline border, 12px radius, 48px tall, 16px text, a 13px Ink Soft label above.

### Tags
Status pills: wash background, status colour text, 12px bold, optional leading icon.

### Navigation
- **Office sidebar (wide):** Cab Navy, white "Book a load" button in Safety Orange Strong, section labels at 60% white, the active item is a white rounded row with ink text, count badges on the right, Feedback and the account at the bottom.
- **Tab bars (phones):** labels under icons, 11px, active in Safety Orange Ink.

### Signature components
- **Stage tracker:** a row of 4px segments, finished ones in ink, with an 11px label and the date under each finished step (Booked → Paid on the load page).
- **Pickup-number card:** Cab Navy, "Pickup number" at 78% white, the number at 30px heavy tabular with 1.5px tracking.
- **Money tiles:** Billing's four tiles (Ready to bill, Waiting on paperwork, Outstanding, Overdue); the selected one gets a 2px orange border.
- **Week strip:** seven day cells on the driver's loads screen, today outlined in orange, the selected day in navy, a dot on days with loads.

## Do's and Don'ts

### Do:
- **Do** keep one orange action per screen area and make it say what it does.
- **Do** use Ink Quiet (#666B74), not lighter greys, for secondary text.
- **Do** put white text only on Safety Orange Strong (#CC4E0B), Cab Navy, Go Green or Stop Red.
- **Do** say what's missing and what to do next, in carrier words (rate con, POD, packet).
- **Do** keep driver screens at 15px body or larger, with one footer button.
- **Do** give every status colour a word.

### Don't:
- **Don't** put white text on bright Safety Orange (#E8590C), or use it for words.
- **Don't** add shadows to cards, gradients, glass or glow.
- **Don't** use a coloured bar down one side of a card to show state; use a full border, a wash or a tag.
- **Don't** float buttons over content on phones (the Feedback link lives in the page flow).
- **Don't** show a faded, disabled button when the fix is a step the user can take; say the step.
- **Don't** go below 11px text, or below 3:1 for controls like switches and checkboxes.
