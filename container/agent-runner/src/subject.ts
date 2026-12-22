/**
 * The message `subject` (Hive): a 2-5 word label an agent in a projected session adds to each message it sends. The recipient never sees it. It rides
 * in the outbound row's content (`{ text, subject }`; delivery never reads it) and the vault transcript prints it after the header line as a cue for
 * search, embedding and the nightly digest. Free text from a model, so it is cleaned here and again by the transcript writer.
 */
export const SUBJECT_MAX = 100;

/** One line, no markdown asterisks, no angle brackets or quotes, collapsed spaces, capped. Empty when nothing usable remains. */
export function cleanSubject(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw
    .replace(/[\r\n\t*<>"`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SUBJECT_MAX)
    .trim();
  return s || undefined;
}

/** The content JSON of an outbound chat row. */
export function chatContent(text: string, subject?: string): string {
  const s = cleanSubject(subject);
  return JSON.stringify({ text, ...(s ? { subject: s } : {}) });
}
