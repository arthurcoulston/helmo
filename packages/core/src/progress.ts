/** Latest authored progress shared by Work and Roadmap. Not a summary. */
export interface LatestProgress {
  at: string;
  note: string;
  actor: { name: string; kind?: string };
}

export const NOTE_BOUND = 280;

/** Bound the author's note at a word boundary where possible and mark the cut.
 *  The shell's browser-side excerpt is tested against the same behavior. */
export function boundNote(note: string, limit = NOTE_BOUND): string {
  const whole = Array.from(note.trim());
  if (whole.length <= limit) return whole.join('');
  const cut = whole.slice(0, limit).join('');
  const boundary = cut.lastIndexOf(' ');
  return `${(boundary > limit / 2 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}
