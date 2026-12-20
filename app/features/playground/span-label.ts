import type { Extent } from "./timetable-camera";

// Coordinates relative to the button's inner border. Panning clips the text
// budget on either axis without moving or resizing the underlying hit target.
export function spanLabelFrame(rect: Extent & { x: number; y: number; border: number }, viewport: Extent) {
  const { x, y, width, height, border } = rect;
  const left = Math.max(0, -x - border), top = Math.max(0, -y - border);
  const w = Math.min(width - 2 * border, viewport.width - x - border) - left;
  const h = Math.min(height - 2 * border, viewport.height - y - border) - top;
  if (w < 20 || h < 14) return null;
  const rows = Math.min(6, Math.floor(h / 14));
  // Keep time and status first. A split lane can fit a short service
  // label, but needs more width for names and more height for spacing.
  const fields = w < 52 ? Math.min(rows, 2) : w < 78 ? Math.min(rows, 3)
    : Math.min(rows, h < 76 ? 3 : h < 122 ? 4 : h < 150 ? 5 : 6);
  return {
    fields, fullTime: w >= 94,
    style: { left, top, width: w, height: h, lineHeight: h >= 16 * fields ? "16px" : "14px", gap: Math.min(5, Math.max(0, h / fields - 16)) },
  };
}
