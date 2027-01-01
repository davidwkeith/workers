---
"@dwk/server": patch
---

`dwk-serve`, `dwk-migrate` and the entry of the image write their logs through `console.info`, `console.warn` and `console.error`, as the [console standard](https://console.spec.whatwg.org/) describes. The lines and their streams do not change.
