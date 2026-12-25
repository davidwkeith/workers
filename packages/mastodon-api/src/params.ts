/**
 * The parameters of a request as Mastodon (Ruby on Rails) reads them: from the
 * query, a form or JSON, with the names `list[]`, `list[][field]` and
 * `list[0][field]` in the first two.
 */

import type { RouteContext } from "./handler.js";

export type Params = Readonly<Record<string, unknown>>;

/** What Rails reads as `false`; every other text is `true`. */
const FALSE = new Set(["0", "f", "false", "off"]);

/** A text or a number as text, or `undefined` for anything else. */
export function asText(value: unknown): string | undefined {
  return typeof value === "string"
    ? value
    : typeof value === "number"
      ? String(value)
      : undefined;
}

/** A yes or no, or `undefined` when the value is empty or not there. */
export function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  const text = asText(value);
  return text ? !FALSE.has(text.toLowerCase()) : undefined;
}

/** The items of a list, which can also come as `{"0": …}` or as one text. */
export function asList(value: unknown): readonly unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") return Object.values(value);
  return value === undefined || value === null ? [] : [value];
}

/** The pairs of a query or a form, with their lists put together. */
function nest(pairs: Iterable<readonly [string, unknown]>): Params {
  const params: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  const rows = new Map<string, Record<string, unknown>>();
  for (const [name, value] of pairs) {
    if (typeof value !== "string") continue;
    const [, base = name, index, field] =
      /^([^[\]]+)\[([^[\]]*)\](?:\[([^[\]]+)\])?$/.exec(name) ?? [];
    if (index === undefined) {
      params[base] = value;
      continue;
    }
    const before = params[base];
    const list: unknown[] = Array.isArray(before) ? before : [];
    params[base] = list;
    if (field === undefined) {
      list.push(value);
      continue;
    }
    // `list[][a]` starts a new row when the last one has an `a` already.
    const key = `${base}[${index}]`;
    let row = rows.get(key);
    if (!row || (index === "" && field in row)) {
      row = Object.create(null) as Record<string, unknown>;
      rows.set(key, row);
      list.push(row);
    }
    row[field] = value;
  }
  return params;
}

/** All parameters. What is in the body wins over the query. */
export async function readParams({
  request,
  url,
}: RouteContext): Promise<Params> {
  const query = nest(url.searchParams);
  try {
    const type = request.headers.get("content-type") ?? "";
    if (type.includes("application/json")) {
      const body: unknown = await request.json();
      return body && typeof body === "object" && !Array.isArray(body)
        ? { ...query, ...body }
        : query;
    }
    if (type.includes("form")) {
      return { ...query, ...nest(await request.formData()) };
    }
  } catch {
    // A malformed body has no parameters; validation answers the 422.
  }
  return query;
}
