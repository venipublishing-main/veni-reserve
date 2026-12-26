export const palette = ["#0f766e", "#1d4ed8", "#be123c", "#7e22ce", "#b45309", "#0369a1"] as const;
export function validColour(value: unknown): string | undefined {
  return typeof value === "string" && value.length === 7 && /^#[0-9a-f]{6}$/i.test(value)
    ? value
    : undefined;
}

// Matches the signed-in automatic palette in the page projection.
export function automaticColour(id: string | null) {
  const last = id && /[0-9a-f]{2}$/i.test(id) ? parseInt(id.slice(-2), 16) : 0;
  return palette[last % palette.length];
}
