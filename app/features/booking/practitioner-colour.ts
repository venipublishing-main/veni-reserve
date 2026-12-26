import type { CSSProperties } from "react";
import { bookingTheme } from "./theme";
import { palette, validColour } from "./colour-token";

export function practitionerTheme(value: unknown): CSSProperties {
  const colour = validColour(value) ?? palette[0],
    rgb = [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16));
  // Near-white choices must not make occupied capacity look like free white cells.
  const fill = rgb.every((v) => v > 230)
    ? "#" +
      rgb
        .map((v) =>
          Math.floor(v * 0.75)
            .toString(16)
            .padStart(2, "0"),
        )
        .join("")
    : colour;
  const theme = bookingTheme(fill) as Record<string, string>;
  const tint = [1, 3, 5].map((i) => Math.round(parseInt(fill.slice(i, i + 2), 16) * 0.12 + 255 * 0.88));
  const edge =
    theme["--booking-on-primary"] === "#000000"
      ? "color-mix(in srgb, " + colour + " 48%, #0f172a)"
      : colour;
  return {
    "--staff-colour": colour,
    "--staff-edge": edge,
    "--staff-booking": fill,
    "--staff-on-colour": theme["--booking-on-primary"],
    "--staff-buffer": `rgb(${tint.join(" ")})`,
    "--lane-line": edge,
    "--lane-ink": "#0f172a",
    "--lane-soft": `rgb(${tint.join(" ")})`,
    "--lane-faint": "#ffffff",
  } as CSSProperties;
}
