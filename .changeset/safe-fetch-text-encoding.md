---
"@dwk/safe-fetch": minor
"@dwk/microsub": patch
"@dwk/webmention": patch
"@dwk/esi": patch
---

A feed or a page in an older encoding keeps its quotes and accents in the Reader, in webmentions and in ESI fragments. Before, each one was read as UTF-8. `@dwk/safe-fetch` exports `readTextCapped` for this: it reads the text in the encoding that the response or the document names, as the [HTML standard](https://html.spec.whatwg.org/multipage/parsing.html#determining-the-character-encoding) describes. `readBodyCapped` still reads UTF-8.
