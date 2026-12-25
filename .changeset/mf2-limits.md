---
"@dwk/mf2": patch
---

The work and the output for one page are bounded.

- `parseHEntries` reads only the properties that it returns, and stops where a page nests too deep or has too much text.
- `sanitizeHtml` with `maxTextLength` also limits the markup, and drops a link with more than 2048 characters.
