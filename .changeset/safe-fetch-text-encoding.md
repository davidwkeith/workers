---
"@dwk/safe-fetch": patch
---

`readBodyCapped` reads the text in the encoding that the response or the document names, as the [HTML standard](https://html.spec.whatwg.org/multipage/parsing.html#determining-the-character-encoding) describes. Before, each body was read as UTF-8, so a feed or a page in an older encoding lost its quotes and accents in the Reader and in webmentions. JSON and URL-encoded forms are still always UTF-8.
