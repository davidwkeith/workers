---
"@dwk/mf2": patch
---

`sanitizeHtml` and `parseHEntries` read pages with a self-closed SVG or MathML element, such as `<svg/>`. Before, they threw an error.
