---
"@dwk/solid-oidc": minor
---

**Behaviour change.** The authorization endpoint reads the [Client ID Document](https://solidproject.org/TR/solid-oidc) of an app: a `redirect_uri` must be in the `redirect_uris` of the document at the `client_id`. For an app that publishes no document, it must be on the origin of the `client_id`. Another one gets a `400`, before `approveAuthorization` runs.

This is the rule of the specification, which the package had listed as not done yet, so the version is minor and not major.

What to do: nothing for an app that publishes a document, or that has its redirect on its own origin. An address that redirects to the document does not count. For another app, set the new `redirectUriPolicy(clientId, redirectUri)`, which replaces the rule. `fetch` and `fetchAllowedHosts` are new too.
