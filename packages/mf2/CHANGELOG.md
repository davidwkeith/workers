# @dwk/mf2

## 1.0.1

### Patch Changes

- 2fb1404: `sanitizeHtml` always escapes `<` and `>` in text, and drops the content of the old raw text elements (`xmp`, `noembed`, `noframes`, `plaintext`). Update to this version, and run stored content through `sanitizeHtml` again.
- 88810b3: The work and the output for one page are bounded.

  - `parseHEntries` reads only the properties that it returns, and stops where a page nests too deep or has too much text.
  - `sanitizeHtml` with `maxTextLength` also limits the markup, and drops a link with more than 2048 characters.

- dce8ea5: `sanitizeHtml` and `parseHEntries` read pages with a self-closed SVG or MathML element, such as `<svg/>`. Before, they threw an error.

## 1.0.0

### Minor Changes

- 427064c: `sanitizeHtml` now rewrites `<img>` to a link to its `src` labeled by its
  `alt` text (same href validation and forced `rel="ugc nofollow"` as any
  link), so a photo reply no longer sanitizes to empty content while nothing
  in stored snapshots auto-fetches attacker-controlled URLs on render; and
  demotes headings `h1`–`h6` to `<p><strong>` bold paragraphs so received
  content can never out-rank the embedding page's own heading hierarchy.
  `@dwk/webmention` mention enrichment and `@dwk/microsub` timeline content
  pick up the new behavior at capture time.
- 55fa4c3: Extract the `h-entry` microformats extractor into a new shared lib, `@dwk/mf2`,
  and use it to enrich received Webmentions (#412).

  - **`@dwk/mf2` (new):** `parseHEntries` — the `HTMLRewriter`-based `h-entry` /
    `h-card` → JF2 extractor moved out of `@dwk/microsub`'s `hfeed.ts` — now also
    recognizes `u-repost-of` / `u-bookmark-of` and captures `e-content` inner
    HTML alongside its text. Ships `sanitizeHtml`, an allowlist sanitizer for
    that captured UGC (formatting tags only, all attributes stripped except a
    validated `a[href]`, `rel="ugc nofollow"` forced onto surviving links,
    text-length truncation), `decodeEntities` (this runtime's `HTMLRewriter`
    hands back raw, undecoded values, so URL/date/plain-text properties decode
    before they are interpreted — an `href` of `…?a=1&amp;b=2` matches the
    target `…?a=1&b=2` — while captured HTML stays encoded), and
    `fnv1aBase36`, the stable-id hash.
  - **`@dwk/microsub`:** consumes `@dwk/mf2` for `parseHFeed` instead of owning
    the extractor; behavior and public surface unchanged (`Jf2Entry` gains
    optional `repost-of` / `bookmark-of`).
  - **`@dwk/webmention`:** verified mentions are enriched from the one `h-entry`
    responding to the target — `interactionType`
    (reply / like / repost / bookmark / mention, precedence reply > repost >
    like > bookmark), `author`, sanitized+truncated `content` HTML, and
    `publishedAt` (declared `dt-published`, else the verification time). The D1
    inbox gains additive nullable columns (`id`, `interaction_type`,
    `author_name`, `author_url`, `author_photo`, `content`, `published_at`) with
    the same `ALTER TABLE` migration pattern as `rsvp`; `id` is a stable
    `wm-{hash}` over `(source, target)` (exported as `mentionId`).
    `VerifiedMention`, `VerifyResult`, and the `webmention_list_received` MCP
    tool output all carry the new fields.

### Patch Changes

- 7d49dd0: `parseHEntries` gave wrong values for common markup. The h-entry part of the
  microformats test suite now runs in the tests.

  - The name, URL and author of a cited post (`u-in-reply-to h-cite`) no longer
    become those of the reply.
  - Every property class of an element counts. Before, `class="p-name u-url"` lost
    the URL, and `class="p-name e-content"` lost the content.
  - The text of a nested property, such as a hashtag, stays in the content text. The
    text of `script` and `style` does not go into it.
  - A `p-summary` inside `e-content` no longer replaces the content.
  - A tagged person (`u-category h-card`), or one that the content mentions, is no
    longer the author. A `p-author` always wins over a bare `h-card`.
  - A `p` or `li` without its optional end tag closes where HTML says it does.

- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.

## 1.0.0-beta.2

### Patch Changes

- 7d49dd0: `parseHEntries` gave wrong values for common markup. The h-entry part of the
  microformats test suite now runs in the tests.

  - The name, URL and author of a cited post (`u-in-reply-to h-cite`) no longer
    become those of the reply.
  - Every property class of an element counts. Before, `class="p-name u-url"` lost
    the URL, and `class="p-name e-content"` lost the content.
  - The text of a nested property, such as a hashtag, stays in the content text. The
    text of `script` and `style` does not go into it.
  - A `p-summary` inside `e-content` no longer replaces the content.
  - A tagged person (`u-category h-card`), or one that the content mentions, is no
    longer the author. A `p-author` always wins over a bare `h-card`.
  - A `p` or `li` without its optional end tag closes where HTML says it does.

## 1.0.0-beta.1

### Major Changes

- Synchronized `v1.0.0-beta.1` release: every package in the workspace is bumped
  to the same version for this coordinated beta milestone. After this release,
  `.changeset/config.json`'s `fixed` group is removed so packages resume
  independent versioning and drift apart again.

## 0.1.0-beta.0

### Minor Changes

- 427064c: `sanitizeHtml` now rewrites `<img>` to a link to its `src` labeled by its
  `alt` text (same href validation and forced `rel="ugc nofollow"` as any
  link), so a photo reply no longer sanitizes to empty content while nothing
  in stored snapshots auto-fetches attacker-controlled URLs on render; and
  demotes headings `h1`–`h6` to `<p><strong>` bold paragraphs so received
  content can never out-rank the embedding page's own heading hierarchy.
  `@dwk/webmention` mention enrichment and `@dwk/microsub` timeline content
  pick up the new behavior at capture time.
- 55fa4c3: Extract the `h-entry` microformats extractor into a new shared lib, `@dwk/mf2`,
  and use it to enrich received Webmentions (#412).

  - **`@dwk/mf2` (new):** `parseHEntries` — the `HTMLRewriter`-based `h-entry` /
    `h-card` → JF2 extractor moved out of `@dwk/microsub`'s `hfeed.ts` — now also
    recognizes `u-repost-of` / `u-bookmark-of` and captures `e-content` inner
    HTML alongside its text. Ships `sanitizeHtml`, an allowlist sanitizer for
    that captured UGC (formatting tags only, all attributes stripped except a
    validated `a[href]`, `rel="ugc nofollow"` forced onto surviving links,
    text-length truncation), `decodeEntities` (this runtime's `HTMLRewriter`
    hands back raw, undecoded values, so URL/date/plain-text properties decode
    before they are interpreted — an `href` of `…?a=1&amp;b=2` matches the
    target `…?a=1&b=2` — while captured HTML stays encoded), and
    `fnv1aBase36`, the stable-id hash.
  - **`@dwk/microsub`:** consumes `@dwk/mf2` for `parseHFeed` instead of owning
    the extractor; behavior and public surface unchanged (`Jf2Entry` gains
    optional `repost-of` / `bookmark-of`).
  - **`@dwk/webmention`:** verified mentions are enriched from the one `h-entry`
    responding to the target — `interactionType`
    (reply / like / repost / bookmark / mention, precedence reply > repost >
    like > bookmark), `author`, sanitized+truncated `content` HTML, and
    `publishedAt` (declared `dt-published`, else the verification time). The D1
    inbox gains additive nullable columns (`id`, `interaction_type`,
    `author_name`, `author_url`, `author_photo`, `content`, `published_at`) with
    the same `ALTER TABLE` migration pattern as `rsvp`; `id` is a stable
    `wm-{hash}` over `(source, target)` (exported as `mentionId`).
    `VerifiedMention`, `VerifyResult`, and the `webmention_list_received` MCP
    tool output all carry the new fields.

### Patch Changes

- 4cd36af: Add a `bugs` field to every publishable package manifest, so the npm package
  page links to the repository issue tracker instead of omitting the "report
  issues" link entirely. Metadata only — no runtime or API change.
