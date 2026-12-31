---
"@dwk/solid-oidc": minor
---

**Behaviour change.** The authorization endpoint reads the [Client ID Document](https://solidproject.org/TR/solid-oidc) of an app: a `redirect_uri` must be on the origin of the `client_id`, or in the `redirect_uris` of the document there. Another one gets a `400`, before `approveAuthorization` runs.

What to do: nothing for an app that has its redirect on its own origin or publishes a document. For another app, set the new `redirectUriPolicy(clientId, redirectUri)`, which replaces the rule. `fetch` and `fetchAllowedHosts` are new too.
