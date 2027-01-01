---
"@dwk/indieauth": minor
---

The new option `clientIdMetadataDocuments` lets an app sign in with the address of its [metadata document](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document) as `client_id`, as [MCP](https://modelcontextprotocol.io/specification/latest/basic/authorization/client-registration) apps do. The server then accepts only a `redirect_uri` that the document lists, which can be `http://localhost` with any port. An app that publishes no list keeps the same-origin rule, and an app whose document cannot be read is refused. The option is off by default.
