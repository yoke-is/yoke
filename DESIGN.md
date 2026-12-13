# Yoke design rules

## No left-edge accent bars

Never add a decorative colored bar or shading along the left edge of a navigation item, card, callout, quote, editor, or selected row. This includes left or inline-start accent borders, directional inset shadows, gradients, and pseudo-elements used as stripes. Neutral decorative stripes are also excluded.

Show active or selected states with a plain background highlight, text weight, or a complete outline. Keep status in its dot, icon, or badge.

Neutral one-pixel structural boundaries between panes, segmented controls, and tree branches remain valid. A timeline spine and a functional progress meter convey structure or measured progress rather than selection decoration.

`src/noLeftAccents.test.ts` checks app styles and inline sources for left accent borders and directional inset shadows. Its structural-divider allowlist permits only the existing neutral one-pixel boundaries.
