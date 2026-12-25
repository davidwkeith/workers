/**
 * An ISO 8601 date, with an optional time (group 1) and UTC offset (group 2).
 * `Date.parse` alone also accepts free text such as "Post 7".
 */
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i;

/** An AS2 time in ms since the epoch, or `NaN`. Without an offset, it is UTC. */
export function parseTime(value: unknown): number {
  const match = typeof value === "string" && ISO_DATE_RE.exec(value);
  return match
    ? Date.parse(match[1] && !match[2] ? `${match[0]}Z` : match[0])
    : NaN;
}
