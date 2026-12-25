/**
 * `@dwk/mf2` — what the extractor and the sanitizer share for reading elements.
 *
 * Void elements have no end tag, so `HTMLRewriter#onEndTag` throws on them.
 * They also carry no text content — a `u-photo` / `dt-published` on one always
 * takes its value from an attribute — so handlers commit immediately and never
 * register an end-tag handler for them.
 */
export const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/**
 * Run `action` when `el` ends. An element with no end tag ends at once: a void
 * element, or a self-closed one in SVG or MathML, for which `onEndTag` throws.
 */
export function atElementEnd(el: Element, action: () => void): void {
  if (!VOID_ELEMENTS.has(el.tagName)) {
    try {
      el.onEndTag(action);
      return;
    } catch {
      // No end tag.
    }
  }
  action();
}

/**
 * Read `html` through `rewriter` for its handlers. A document that nests deeper
 * than the runtime can hold ends there, as if it were cut off.
 */
export async function scan(
  rewriter: HTMLRewriter,
  html: string,
): Promise<void> {
  try {
    await rewriter.transform(new Response(html)).text();
  } catch (error) {
    if (!/memory limit/i.test(String(error))) throw error;
  }
}
