# Sign-in with a real Bluesky account (`atproto-oauth-live`)

No published suite tests an AT Protocol OAuth **client**, so a person does this run
with a real account. It takes about five minutes.

You need a deployed conformance target
([README](../packages/conformance-target/README.md)) and a Bluesky account.

Open `https://conformance.dwk.io/atproto-sign-in`.

| #   | Step                                                                                                          | Result                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 1   | Enter your handle and press **Sign in**.                                                                      | Your own server asks you to approve `conformance.dwk.io`. It asks only to identify you, not for access to posts. |
| 2   | Approve.                                                                                                      | The page shows your handle and your DID.                                                                         |
| 3   | In Bluesky, open the list of connected apps in the account settings.                                          | `conformance.dwk.io` is not there, because the package gave the token back.                                      |
| 4   | Press **Sign out**.                                                                                           | The page shows the form again.                                                                                   |
| 5   | Sign in again, and press **Deny** at your server.                                                             | The page shows `access_denied`.                                                                                  |
| 6   | Enter a handle that does not exist, such as `no-such-name-4711.bsky.social`.                                  | The page shows `handle_not_found`.                                                                               |
| 7   | If you have one, sign in with an account whose handle is your own domain, or that is not on a Bluesky server. | As steps 1 and 2.                                                                                                |

Do step 1 in Chrome and in Safari: the page has `form-action 'self'`, which the two
browsers apply differently.

## Record the result

In `status.json`, set `@dwk/atproto-oauth` → `suites` → `atproto-oauth-live` to
`passing`, with the date in `lastRun`.
