---
"@dwk/mf2": patch
---

`sanitizeHtml` always escapes `<` and `>` in text, and drops the content of the old raw text elements (`xmp`, `noembed`, `noframes`, `plaintext`). Update to this version, and run stored content through `sanitizeHtml` again.
