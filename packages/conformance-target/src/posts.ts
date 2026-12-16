/**
 * Post permalinks: `@dwk/micropub` mints each post's URL under the base
 * (`${BASE_URL}/<slug>`) but serves nothing there, so without this mount a
 * post's `Location` 404s when micropub.rocks (or a person) follows it. This
 * renders the stored mf2 as a minimal `h-entry` page, `410 Gone` once the post
 * is deleted, and `404` for any URL the store does not know. Drafts and
 * visibility are not enforced: this is a conformance target, not a site.
 */

import { createMicropubStore } from "@dwk/micropub";
import type { PostRecord } from "@dwk/micropub";

import type { ConformanceEnv } from "./config.js";

type Handler = (
  request: Request,
  env: ConformanceEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

const HTML_HEADERS = { "content-type": "text/html; charset=utf-8" };

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** A property value as text: plain strings, `{ value }` / `{ html }` objects, or JSON. */
function valueText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const v = value as { value?: unknown; html?: unknown; url?: unknown };
    if (typeof v.value === "string") return v.value;
    if (typeof v.html === "string") return v.html;
    if (typeof v.url === "string") return v.url;
  }
  return JSON.stringify(value);
}

/** The mf2 class prefix for a property: `u-` for URL-ish ones, `dt-` for dates, else `p-`/`e-`. */
function classFor(name: string): string {
  if (name === "content") return "e-content";
  if (["published", "updated", "start", "end"].includes(name))
    return `dt-${name}`;
  if (
    [
      "url",
      "photo",
      "video",
      "audio",
      "syndication",
      "in-reply-to",
      "like-of",
      "repost-of",
      "bookmark-of",
      "uid",
    ].includes(name)
  ) {
    return `u-${name}`;
  }
  return `p-${name}`;
}

function renderPost(post: PostRecord): string {
  const rows = Object.entries(post.properties)
    .flatMap(([name, values]) =>
      values.map(
        (value) =>
          `  <li><span class="${classFor(name)}">${escapeHtml(valueText(value))}</span></li>`,
      ),
    )
    .join("\n");
  const type = escapeHtml(post.type);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${type}</title>
</head>
<body>
<article class="${type}">
<a class="u-url" href="${escapeHtml(post.url)}">${escapeHtml(post.url)}</a>
<ul>
${rows}
</ul>
</article>
</body>
</html>
`;
}

/** GET/HEAD a stored post at its own URL. */
export function createPostPermalinks(env: ConformanceEnv): Handler {
  const store = createMicropubStore(env);
  return async (request) => {
    const requested = new URL(request.url);
    const url = new URL(requested.pathname, env.BASE_URL).href;
    const post = await store.getPost(url);
    if (!post) return new Response("Not Found", { status: 404 });
    if (post.deleted) return new Response("Gone", { status: 410 });
    const body = request.method === "HEAD" ? null : renderPost(post);
    return new Response(body, { status: 200, headers: HTML_HEADERS });
  };
}
