# Research: phone layout and type in the staff portal

**Question.** On phones of 360 to 390px, the staff portal's text sizes look inconsistent, and text and layout take too much room: on Schedule the calendar starts about 60% of the way down. What sizes, heights and patterns should it use?

**Answer.** Two separate faults.

1. **Stacked bars push the calendar down.** Added up from the source, the grid starts about 307px down, or 360px while "Pick a slot" shows. That is 46% and 54% of the 664px Safari shows on a 390px iPhone. Smaller text barely moves it; merging rows brings it to about 211px (32%), or 155px (23%) if the page title moves into the top bar.
2. **The phone scale steps up.** `globals.css` makes `text-sm` 16px and `text-xs` 14px below 768px, against 14 and 12 on a desktop. Removing that step makes lists denser.

> Research, not a spec. Read on 2 January 2027; repo at `33a7b5eb`. **[J]** marks our judgement: no source gives that number. Repo heights are added up from the classes, not measured on a device. 1dp (Android) and 1pt (Apple) are treated as 1 CSS px.

## What to do

### Your working limits

| Limit | Verdict |
|---|---|
| Text people read at least 14px | **Keep.** It is Material's medium body size and Carbon's product size. It is a choice, not a consensus: Shopify used 16px on phones and Apple's default is 17pt |
| Secondary labels at least 12px | **Keep**, for support text only. Apple's floor is 11pt; Atlassian says to avoid 12px except in fine print |
| Touch targets at least 44px | **Keep.** Matches Apple and WCAG AAA. Material asks 48; WCAG AA requires only 24. The drawn control may be smaller |
| Inputs at least 16px on phones | **Keep.** Confirmed in WebKit's source. Applies to what is typed, not to labels or buttons |
| Nothing breaks at 130% | **Too low.** WCAG AA is 200% text, plus no sideways scrolling at 320px wide. Use 130% as an extra check |

### Rules

| # | Rule | Number | Source |
|---|---|---|---|
| 1 | Four text sizes, the same on phone and desktop. Delete the phone step-up of `--text-sm` and `--text-xs` | 22/28, 16/24, 14/20, 12/16 | [Material tokens][m-type]; choosing 14 over 16 is [J] |
| 2 | 14px for anything needed to do the job: names, times, amounts, statuses, buttons. 12px only for what supports it | 14 and 12 | [Material][m-type], [Apple][a-type], [Atlassian][atl] |
| 3 | Three weights, none light. Sizes in `rem`, line heights without a unit | 400, 500, 600 | [Apple][a-type], [Chrome][c-scale]; the count is [J] |
| 4 | Press area at least 44px both ways. Draw chips and segments smaller if useful | 44 pressed, 32 to 40 drawn | [Apple][a-btn], [Material][m-target] |
| 5 | Leave space between separate controls; never let press areas overlap | 8px | [Material][m-target] |
| 6 | What is typed in a field is 16px on touch screens. Never block zoom | 16px | [WebKit source][wk], [MDN viewport][mdn-vp] |
| 7 | Page edge 16px. Lists and the calendar run edge to edge, with the 16px inside the row | 16px | [Material compact][m-compact]; edge to edge is [J] |
| 8 | Gaps in steps of 4: 4 inside a group, 8 between controls, 16 between sections | 4, 8, 16 | [Atlassian spacing][atl-space]; the mapping is [J] |
| 9 | Row heights are minimums, never fixed | one line 44, two lines 60, three lines 76 to 80 | [J]; Material's are [56, 72, 88][m-list] |
| 10 | Top bar 56, tab bar 64 plus the safe area. Keep the tab bar on screen | 56, 64 | [Material nav bar][m-nav], [Apple tab bars][a-tab]; 56 is [J] |
| 11 | On Schedule, the grid starts at most a third of the way down | at most 216px at 390×664 | [J], from [NN/g][nn-ratio] |
| 12 | One date row: arrows, date, Today, view menu, Filters. Then the week strip. Nothing else above the grid | 52px and 45px | [J] |
| 13 | One thing scrolls on Schedule: the grid. Size it to the space left, not by a subtracted constant | `100dvh` shell, `flex-1 min-h-0` | [web.dev][wd-units]; layout is [J] |
| 14 | "Pick a slot" sits above the tab bar, pushes nothing down, and stays until a pick or Cancel | 48px | [Carbon][carb-notif]; position is [J] |
| 15 | Lists become stacked rows. Only tables read by comparing columns scroll sideways, in their own box, first column and headings stuck | – | [NN/g tables][nn-tables], [WCAG 1.4.10][w-reflow] |
| 16 | Filters behind one button that shows how many are on; each pick applies at once | – | [NN/g filters][nn-filter] |
| 17 | Test at 200% and 320px, not only 130% | see [the test list](#how-to-test) | [WCAG 1.4.4][w-resize], [1.4.10][w-reflow] |

### Schedule, rebuilt

Heights at 390px:

| Row | Now | Step 1 | Step 2 |
|---|---|---|---|
| Top bar | 56 | 56 | 56, holds the title and Add |
| Page padding above | 16 | 8 | 0 |
| Title and Add buttons | 60 | 48 | – |
| Card border | 1 | 1 | 1 |
| Date controls | 121, two rows | 53, one row | 53 |
| Week strip | 53 | 45 | 45 |
| **Grid starts at** | **307** (46%) | **211** (32%) | **155** (23%) |
| With "Pick a slot" | 360 (54%) | 211 | 155 |
| Hours visible above the tab bar, at 72px an hour | 4.1 (3.3 with the notice) | 5.4 | 6.2 |

- **Step 1 fits the agreed standard.** Build this now.
- **Step 2 needs the owner's yes.** The standard keeps the phone header as it is, and that bar also holds the location switcher on some pages.

## Evidence

### 1. Type scale

| Source | Main text | Secondary | Smallest |
|---|---|---|---|
| [Material 3][m-type] | body large 16/24, medium 14/20 | body small 12/16 | label small 11/16 |
| [Apple, default setting][a-type] | body 17/22 | subhead 15/20, footnote 13/18 | caption 2, 11/13; stated minimum 11 |
| [Shopify Polaris, phone theme][pol-mobile] | 16/24 | 14/20 | 12/16 |
| [Shopify Polaris, desktop][pol-text] | 13/20 | 12/16 | 11/12 |
| [IBM Carbon, product set][carb-type] | 14 | – | scale starts at [12][carb-scale] |
| [GOV.UK, small screens][gov-type] | 19/25 | 16/20 | 16 |
| [Atlassian][atl] | 16 for long text | – | 12, "except for in fine print" |

- **They disagree about phones.** Polaris made text larger on a phone, to the same 16, 14 and 12 the portal uses there now. Carbon's product headings keep one size at every width. GOV.UK recently raised its small-screen sizes, but serves public reading, not dense work.
- **Why 14 here [J].** Staff scan short strings, and density is the complaint. 14/20 is a published body size. If staff find it small, raise row names to 16 first, not everything.
- **How many sizes.** No source sets a number. Material ships 15 styles, says a product will likely not need them all, and [shows a reduced set of five][m-type-page]. The portal's four fit that.
- **Line height.** Material suggests [about 1.5 for body and 1.2 for larger type][m-apply]; its 14/20 is 1.43. Apple warns against tight leading at [three or more lines][a-type].
- **Weight.** Apple says to avoid light weights, [especially when text is small][a-type]. Carbon uses [semibold for section headers, not long text][carb-scale].
- **rem or px.** Use `rem`: [Atlassian][atl], [GOV.UK][gov-type] and [Chrome][c-scale] all do. The portal's `calc(14rem / 14.4)` is valid and comes out at 14px on its 90% root.

Polaris React is deprecated and archived, and its site now redirects. The links above go to the archived source. The standard's Shopify index layout link is dead for the same reason.

### 2. Touch targets

| Source | Size | Spacing |
|---|---|---|
| [WCAG 2.5.8][w-min], AA | 24×24 CSS px | smaller is allowed if 24px circles centred on each don't touch another target |
| [WCAG 2.5.5][w-enh], AAA | 44×44 CSS px | – |
| [Apple][a-acc] | 44×44 default, 28×28 minimum | about 12pt around controls with a visible edge, 24pt without |
| [Material 3][m-target] | 48×48, about 9mm | 8dp or more "in most cases" |
| [NN/g][nn-touch] | 1cm×1cm | enough space, after size |

- **Drawn size may be smaller.** Material's own example is a [24dp icon in a 48dp target][m-target]. Its filter chip is [32dp tall][m-chip] and its segmented button [40dp][m-seg].
- **The repo can already do this.** `press-area` and `tap-area` in `globals.css` extend a press. The global 44px `min-height` on `button` makes controls *look* 44px tall, so a drawn-small control needs `data-compact` plus `press-area`.
- **Density is not a reason to shrink targets.** Material says not to scale components below [48 by default][m-density]; cut padding and rows instead.
- **Timetable slots.** A half-hour slot is 36px tall: passes AA, misses 44. Acceptable [J], since its height is its meaning. Don't cut the hour below 72px.

### 3. Inputs and iOS zoom

WebKit's focus code scales the page by [`16 / fontSize`][wk], so text under 16px zooms in. Current code skips a change under 10%, which would spare 15px. We don't know which iOS versions have that exception, so keep 16.

- `globals.css` already floors `input` and `textarea` at 16px. Keep that rule when the scale changes. It reads `--text-base`, which stays 16.
- Dropdowns are the portal's own `SelectMenu`, whose trigger is a button, so its text can be 14px.
- Don't fix zoom with `maximum-scale` or `user-scalable=no`. MDN says blocking zoom stops people with low vision [reading the page][mdn-vp].

### 4. Edges, gaps and rows

- **Edge:** Material sets [16dp margins under 600dp][m-compact].
- **Steps:** Atlassian's scale is built on [8px, with 2, 4, 6 and 12 below 16][atl-space].
- **Rows:** Material's lists are [56, 72 and 88dp][m-list]. Carbon's table rows are [24 to 64px][carb-table], with 64 meant for two lines; its small sizes suit a mouse.
- **The portal's row.** `DataTable` uses 12px above and below. Two lines are 68px now and 60px at 14/20 and 12/16. That is 12% shorter with the same padding.
- **Compact mode:** don't add one [J]. Material wants density to be [the person's choice][m-density], which means another setting to build and test.

### 5. Bars, scrolling and safe areas

| Part | Source | Portal now | Use |
|---|---|---|---|
| Top bar | Material small app bar [64dp][m-appbar] | 56 | 56 [J] |
| Tabs | Material [48dp][m-tabs] | – | 44 to 48, one row |
| Bottom bar | Material, now [64dp, was 80][m-nav] | 64 | 64 |
| Tab bar items | [Three to five][m-navg] | – | five at most |

- **What may hide.** Material lets tabs [scroll away and return on scrolling up][m-tabsg]. Apple shrinks a [large title to a standard one][a-toolbar] on scroll, and says [not to hide the tab bar][a-tab] between sections.
- **Is a title needed?** Apple says a title may be left out [if it seems redundant][a-toolbar]. That supports step 2, as the tab bar already names the page. Keep an `h1` for screen readers.
- **How much may stick.** No standard gives a limit. NN/g calls [13:1 content to controls reasonable and 2:1 miserly][nn-sticky] on a phone. Schedule after step 2 is still about 2:1 (443px of grid, 221px of bars), because its date rows stay put. Elsewhere, stick only the top bar and tab bar: 543 to 121, about 4.5:1.
- **At high zoom, let bars go.** WCAG's Reflow page [strongly suggests static positions at small viewport sizes][w-reflow]. Un-stick Schedule's rows below 260px wide, where the portal already has zoom rules.
- **Focus.** A sticky bar must not [entirely cover the focused control][w-focus]. Keep `scroll-padding` equal to the bars' heights.
- **Safe areas.** Use [`max(12px, env(safe-area-inset-left))`][wk-safe] for a minimum edge, and add the bottom inset under the tab bar. The portal does the second already, with `viewport-fit=cover`.
- **Viewport units.** `svh` is the height with browser bars showing, `lvh` with them hidden, and [`dvh` changes as they move][wd-units]. Use `dvh` for a page whose body doesn't scroll, `svh` for a minimum height, and never `vh`.
- **Keyboard.** By default it shrinks only the [visual viewport][c-vp], so `dvh` does not make room for it.

### 6. The day schedule

No design system we could read publishes a phone day view with sizes. This section is judgement, built on the rules above.

**The double scroll.** The grid box is `max-h-[calc(100dvh-16rem)] min-h-[420px]`. On the 90% root, 16rem is 230px, but 307px sits above the grid and 65px below. The box runs past the screen, so both page and grid scroll. Replace the constant with a full-height column and `flex-1 min-h-0` on the grid. `main` has `overflow-auto`, so check which element really scrolls before making anything sticky.

**Date row, 44px controls with 4px above and below:**

- Left: previous, date, next. The date opens a date picker. Drop the year and long weekday; at 360px "2 Jan" is enough, since the strip shows the weekday.
- "Today" only while another day is shown.
- Right: a "Day ▾" menu in place of four segments, then a Filters icon with its count.

Four segments are [within Apple's limit of five][a-seg], so this is about room, not correctness. The cost is one more tap to change view. NN/g warns that [hidden controls are forgotten][nn-ratio], which is why the button names the current view and Filters shows its count.

**Week strip.** Keep it: one tap per day, in 45px. At 360px with 8px edges and 4px gaps, each day is about 46px wide.

**Page padding.** Run the calendar edge to edge, like the lists.

**Text in blocks.** Title 14, time 12. A one-hour block is 72px, room for both.

### 7. Tables and filters

| Table | On a phone |
|---|---|
| Customers, sales, attendance, requests | Stacked rows: name left, amount or status right, the rest under it. This is the standard's rule |
| A statement compared across months or entities | Sideways scroll in its own box, first column and headings stuck, last visible column cut off |
| Priority columns (hiding some) | Avoid, unless the row opens to show the rest [J] |

- NN/g finds sideways scrolling ["somewhat acceptable for large tables"][nn-tables] on phones. It asks for stuck headings, a stuck left column and a visible sign of more.
- WCAG lets a data table scroll both ways, but [not the heading, search or pager around it][w-reflow], and each cell must still fit.
- Right-align numbers, with `tabular-nums`. Polaris preferred [tabular numbers over a mono font][pol-font].
- **Filters.** NN/g prefers a tray that [keeps some results in view][nn-filter] over a separate screen. `FilterBar` opens filters in place on lists, which does that. On Schedule keep the dialog, as opening in place would push the grid down.

### 8. Larger text

**How people enlarge a web page**

| Setting | Effect on the portal |
|---|---|
| Chrome Android, Settings > Accessibility > [Default zoom][c-zoom], or per site | Full page zoom. Everything grows and the page gets narrower in CSS px |
| iOS Safari, [Page Zoom][a-zoom] | The same |
| Android or iOS system text size | [Usually nothing][css-env] on a web page today |

Full zoom means 130% on a 360px phone is a **277px** page, and 200% is **180px**. So 130% is already narrower than WCAG's 320.

About [37% of Android and 34% of iOS users][css-env] have changed their system text size, by the proposal's own figures. Chrome shipped an opt-in, [`<meta name="text-scale" content="scale">`][blink], in version 146. Safari [does not support it][ciu].

**Don't add that tag in this fix:**

- Chrome's guide says not to set the root `font-size` [at all][c-scale]; the portal sets 90%. [MDN][mdn-scale] only rules out absolute values. We have not tested 90% with it.
- Spacing is in `rem`, so padding would grow as well.
- `HOUR_HEIGHT` is 72 fixed pixels, so calendar text would outgrow its blocks.

**What WCAG AA asks**

- **[1.4.4][w-resize]:** text reaches 200% with nothing lost. Any one browser method may be used, and steps in between must work too.
- **[1.4.10][w-reflow]:** no scrolling in two directions at 320px wide, except tables and similar.
- **[1.4.12][w-space]:** nothing lost when a user sets line height 1.5, paragraph spacing 2, letter spacing 0.12 and word spacing 0.16, each times the font size.

All three fail for the same reason: fixed heights. Use `min-height` on anything holding text, and let labels wrap.

#### How to test

1. **Widths:** 390, 360, 320, then 277 (360 at 130%) and 180 (360 at 200%). Expect no sideways page scroll.
2. **Text only:** set `html { font-size: 117% }` (130% of 90), then `180%` (200%).
3. **Spacing:** inject `* { line-height: 1.5 !important; letter-spacing: .12em !important; word-spacing: .16em !important }` and `p { margin-bottom: 2em !important }`.
4. **Grid position:** at 390×664, assert the grid's top is at most 216px, with "Pick a slot" on and off.
5. **Targets:** assert each press area is at least 44px. Measure the extended area, not only the element's box.
6. **Real phones:** focus each field in iOS Safari and check the page doesn't zoom. In Chrome Android set Default zoom to 130% or the nearest step.

Playwright's iPhone 13 profile is 390×664, which is where the 664 comes from.

### 9. Temporary notices

"Pick a slot… Cancel" is a mode the person started, not news. So it must not time out, and needs its own way out.

- **Stays put.** Carbon's inline notices [don't dismiss themselves][carb-notif]. Material says auto-dismissing ones are [inaccessible on the web][m-snack] unless the message also appears elsewhere.
- **Where.** Material puts short messages [at the bottom, in front of content, not over navigation][m-snack]. Place this above the tab bar, 48px tall, and pad the grid's end by 48px.
- **Words.** "Tap a time for the new class" and a 44px Cancel. Material allows [two lines on a phone][m-snack].
- **Screen readers.** Use `role="status"`, so it is announced [without taking focus][w-status].
- **Errors never go in a toast.** NN/g saw a person wait five minutes after [missing one that faded][nn-notif].

## Open questions

1. **Is 14px comfortable for this staff?** Sources split between 14 and 16 to 17. Try it with the oldest phone and the least keen eyesight on the team.
2. **May Schedule's title and Add move into the top bar (step 2)?** It saves 56px but changes the agreed standard.
3. **System text size.** Worth its own piece of work, after 200% passes.

**Not verified**

- Nothing was measured or run on a phone. The heights come from reading classes.
- Android Chrome's visible height at 360px wide. Percentages use the iPhone figure.
- Which iOS versions skip small focus zooms.
- SAP's calendar guidance, which has a day view, refused our reader.
- NN/g's 2:1 and 13:1 are examples in an article, not thresholds from a study.

[m-type]: https://github.com/material-components/material-web/blob/main/tokens/versions/latest/sass/_md-sys-typescale.scss
[m-type-page]: https://m3.material.io/styles/typography/type-scale-tokens
[m-apply]: https://m3.material.io/styles/typography/applying-type
[m-target]: https://m3.material.io/foundations/designing/structure
[m-density]: https://m3.material.io/foundations/layout/grids-spacing/density
[m-compact]: https://m3.material.io/foundations/layout/breakpoints/compact
[m-list]: https://github.com/material-components/material-web/blob/main/tokens/versions/latest/sass/_md-comp-list.scss
[m-chip]: https://github.com/material-components/material-web/blob/main/tokens/versions/latest/sass/_md-comp-filter-chip.scss
[m-seg]: https://github.com/material-components/material-web/blob/main/tokens/versions/latest/sass/_md-comp-outlined-segmented-button.scss
[m-appbar]: https://github.com/material-components/material-web/blob/main/tokens/versions/latest/sass/_md-comp-top-app-bar-small.scss
[m-nav]: https://github.com/material-components/material-components-android/blob/master/docs/components/BottomNavigation.md
[m-navg]: https://m3.material.io/components/navigation-bar/guidelines
[m-tabs]: https://github.com/material-components/material-components-android/blob/master/docs/components/Tabs.md
[m-tabsg]: https://m3.material.io/components/tabs/guidelines
[m-snack]: https://m3.material.io/components/snackbar/guidelines
[a-type]: https://developer.apple.com/design/human-interface-guidelines/typography
[a-acc]: https://developer.apple.com/design/human-interface-guidelines/accessibility
[a-btn]: https://developer.apple.com/design/human-interface-guidelines/buttons
[a-tab]: https://developer.apple.com/design/human-interface-guidelines/tab-bars
[a-toolbar]: https://developer.apple.com/design/human-interface-guidelines/toolbars
[a-seg]: https://developer.apple.com/design/human-interface-guidelines/segmented-controls
[a-zoom]: https://support.apple.com/guide/iphone/customize-your-safari-settings-iphb3100d149/ios
[w-min]: https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html
[w-enh]: https://www.w3.org/WAI/WCAG22/Understanding/target-size-enhanced.html
[w-resize]: https://www.w3.org/WAI/WCAG22/Understanding/resize-text.html
[w-reflow]: https://www.w3.org/WAI/WCAG22/Understanding/reflow.html
[w-space]: https://www.w3.org/WAI/WCAG22/Understanding/text-spacing.html
[w-focus]: https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum.html
[w-status]: https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html
[wk]: https://github.com/WebKit/WebKit/blob/main/Source/WebKit/UIProcess/API/ios/WKWebViewIOS.mm
[wk-safe]: https://webkit.org/blog/7929/designing-websites-for-iphone-x/
[mdn-vp]: https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/meta/name/viewport
[mdn-scale]: https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/meta/name/text-scale
[wd-units]: https://web.dev/blog/viewport-units
[c-vp]: https://developer.chrome.com/blog/viewport-resize-behavior
[c-scale]: https://developer.chrome.com/docs/modern-web-guidance/guides/accessibility/respect-os-text-scale
[c-zoom]: https://support.google.com/chrome/answer/96810?hl=en&co=GENIE.Platform%3DAndroid
[css-env]: https://drafts.csswg.org/css-env-1/explainers/env-preferred-text-scale.html
[blink]: https://groups.google.com/a/chromium.org/g/blink-dev/c/0yp2ygJK5HE
[ciu]: https://caniuse.com/wf-meta-text-scale
[pol-mobile]: https://github.com/Shopify/polaris-react/blob/main/polaris-tokens/src/themes/light-mobile.ts
[pol-text]: https://github.com/Shopify/polaris-react/blob/main/polaris-tokens/src/themes/base/text.ts
[pol-font]: https://github.com/Shopify/polaris-react/blob/main/polaris.shopify.com/content/design/typography/font-and-typescale.mdx
[carb-type]: https://github.com/carbon-design-system/carbon-website/blob/main/src/pages/elements/typography/type-sets.mdx
[carb-scale]: https://github.com/carbon-design-system/carbon-website/blob/main/src/pages/elements/typography/overview.mdx
[carb-table]: https://github.com/carbon-design-system/carbon-website/blob/main/src/pages/components/data-table/style.mdx
[carb-notif]: https://github.com/carbon-design-system/carbon-website/blob/main/src/pages/components/notification/usage.mdx
[atl]: https://atlassian.design/foundations/typography/applying-typography
[atl-space]: https://atlassian.design/foundations/spacing
[gov-type]: https://design-system.service.gov.uk/styles/type-scale/
[nn-ratio]: https://www.nngroup.com/articles/content-chrome-ratio/
[nn-sticky]: https://www.nngroup.com/articles/sticky-headers/
[nn-touch]: https://www.nngroup.com/articles/touch-target-size/
[nn-tables]: https://www.nngroup.com/articles/mobile-tables/
[nn-filter]: https://www.nngroup.com/articles/mobile-faceted-search/
[nn-notif]: https://www.nngroup.com/articles/indicators-validations-notifications/
