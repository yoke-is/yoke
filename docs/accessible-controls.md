# Accessible controls

How Yoke's menus, windows, popovers, tabs, tooltips, inputs and buttons measure up to the
[WAI-ARIA Authoring Practices](https://www.w3.org/WAI/ARIA/apg/patterns/), what was fixed, and what is left.
Measured on 28 December 2026 in Chromium and WebKit, the Mac app's own engine, with each control
opened from the keyboard on the mock page.

## Recommendation: fix in place, no library

Adopt no headless library now. Keep Yoke's own controls, and give the shared keyboard behaviour one home.

- **The best-known libraries need a framework.** Radix, Base UI and shadcn/ui are React. Yoke's window
  is plain TypeScript; React is only in the sketch board. Using them means moving the window to React first.
- **[Zag.js](https://github.com/chakra-ui/zag) does have a plain JavaScript adapter**, so it is the one to
  pick if this changes. It runs a state machine per control, which the caller creates, starts and stops. Yoke
  draws the window anew on each change, so every control on every draw would need that wiring.
- **The gaps were few and the same everywhere.** Names and roles were already good. What was missing was
  where the keyboard goes, and that can be handled by role from one place.

Look again if the window moves to a framework, or if Yoke needs a control that is hard to get right by
hand, such as a date picker, a tree or nested menus.

## How it works

`src/components/controlKeys.ts` listens once, on the document, and goes by role, so a control has the
behaviour as soon as it has the right markup:

| Markup | What it gets |
| --- | --- |
| `role="dialog"` with `aria-modal="true"`, drawn by the window | Takes focus when it opens, keeps Tab inside, gives focus back when it closes |
| `role="menu"` with `menuitem`, `menuitemradio` or `menuitemcheckbox` | Up, Down, Home and End |
| `role="tablist"` with `role="tab"` | Left, Right, Home and End; Enter shows the tab |

A menu also needs its own code to put focus on its first item as it opens, and a `focusKeyed` key on each
item with its button as the fallback, so a redraw and closing both leave focus somewhere sensible.
A window appended straight to `<body>` uses `modal()` in `src/components/modal.ts`.

`dev/controls.check.mjs` checks all of this in a browser. Add a new menu, tab list or window to its lists.
`src/components/controlsListed.test.ts` fails until each menu, tab list and `aria-modal` window written out in `src/` is
there, or is left out with a reason. It doesn't see a window made with `modal()` or a native `<dialog>`, which
have Tab from the helper or the browser: add one by hand if the check should drive it.

## The audit

| Control | Before | Now |
| --- | --- | --- |
| **Windows** (Share, Add agents, Keyboard shortcuts, Edit profile, Delete account, What's new, Record a short, Report a problem, an Inbox card) | Tab went to the page behind in all nine. Six of them opened without taking focus. | Fixed |
| Search palette, confirmations, picture viewer | Keep Tab themselves | No change |
| **Menus** (account, agent ⋯, message ⋯, priority, rank, a canvas's Export) | Only the account menu had arrow keys, and none had Home and End. Agent, message and Export opened without taking focus. Agent, priority, rank and Export lost it on Escape. | Fixed |
| Projects list | A list of buttons that opens and closes, not a menu | No change |
| **Here/Away settings** | No role. Didn't take focus; Escape and a click outside did nothing. | Fixed |
| **Terminal tabs** | No arrow keys, every tab was a Tab stop, tabs weren't tied to their shells | Fixed |
| Tooltips | The browser's own `title`, which the keyboard can't show. Icon buttons carry the same words as their name. | Left |
| Inputs | Every field on eight main views has a name | No change |
| Buttons | All 540 controls on eight main views have a name. The board's priority and rank are `span`s that act as buttons, with Enter, Space and a focus ring. | No change |
| Reduced motion | Respected by the live view, drag, prompt rail, Memory map and What's new. The voice button's pulse keeps going. | Left |

## Left to do

1. The @ menu in the message box doesn't tell a screen reader which row is chosen (`aria-activedescendant`).
2. The voice button's pulse ignores the reduced-motion setting.
3. Typing a letter in a menu doesn't jump to an item. The pattern makes it optional.
4. Several windows still have Tab handling of their own (`modal()`, the confirmation, the picture viewer,
   What's new's enlarged demo). They work, and could move to the shared handling.

Not covered: colour contrast, zoom, and a listen-through with VoiceOver. This looked at keyboard, focus,
roles and names.
