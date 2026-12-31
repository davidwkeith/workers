---
"@dwk/safe-fetch": minor
"@dwk/indieauth": patch
"@dwk/oauth": patch
"@dwk/mcp": patch
"@dwk/micropub": patch
"@dwk/microsub": patch
"@dwk/websub": patch
"@dwk/webmention": patch
---

Each endpoint has a limit on the size of a JSON or form body: 64 KiB for the IndieAuth, OAuth, WebSub and Webmention forms, 256 KiB for Microsub, and 2 MiB for MCP and Micropub (`maxMediaBytes` for a multipart body, as before). A larger body gets the answer of a body that cannot be parsed. MCP reads the body after the token check. `@dwk/safe-fetch` exports `limitRequestBody(request, maxBytes)` for this.
