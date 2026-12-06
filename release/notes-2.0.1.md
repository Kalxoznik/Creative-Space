The look of 2.0, reviewed against the Figma mock-ups and corrected.

- **Review against the mock-ups** — cards lose their hairline in both themes (they are a step lighter than the column already) and show nothing under the pointer; the selected card's accent ring is back (a no-op class had been overriding it), drawn 2 px inside the edge so the column cannot clip it; a dragged card floats on its shadow alone; the task panel is 340 px wide, as drawn; the pencil on an agent's row is always visible, not only on hover. The dark window is the flat graphite of the mock-up — no glow, and the frosted columns no longer tint it blue — so every dark surface now samples to the Figma variable it is bound to. The sidebar has no edge lines; the small icon buttons (⋮, +, ×) light up as rounded squares, not circles.

Apple silicon only, unsigned — on first launch use System Settings → Privacy & Security → Open Anyway. Full notes in CHANGELOG.md.
