---
"@dwk/mf2": patch
---

`parseHEntries` gave wrong values for common markup. The h-entry part of the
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
