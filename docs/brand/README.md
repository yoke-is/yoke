# Yoke brand kit

Everything here is in [yoke-brand.zip](yoke-brand.zip), and made from the app's own logo files by
`python3 -I docs/brand/build.py` (needs `rsvg-convert`). Don't edit the files by hand: change the
logo in `src/assets/` and run it again.

## Colours

| Name | Hex | Use |
|---|---|---|
| Amber | `#FFB200` | The rake's bar and the o of the wordmark. A mark and fill colour, never text. |
| Ink | `#15140F` | The rest of the mark, on light backgrounds. |
| Ink on dark | `#F4F2EC` | The rest of the mark, on dark backgrounds. |

## Files

Each mark comes in an `on-light` version (ink letters) and an `on-dark` version (light letters).
Each is an SVG, plus a transparent PNG at 1x and 2x.

| Mark | Files | 1x width |
|---|---|---|
| Wordmark: the letters alone | `yoke-wordmark-on-light`, `yoke-wordmark-on-dark` | 400 px |
| Stacked lockup: the rake above the letters | `yoke-lockup-on-light`, `yoke-lockup-on-dark` | 480 px |
| One-line lockup: the rake beside the letters | `yoke-lockup-line-on-light`, `yoke-lockup-line-on-dark` | 640 px |
| Symbol: the rake alone | `yoke-symbol-on-light`, `yoke-symbol-on-dark` | 256 px |

Leave clear space around a mark at least the height of the o, and don't recolour, stretch or
outline it.
