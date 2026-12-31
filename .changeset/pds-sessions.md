---
"@dwk/atproto-pds": minor
---

- `com.atproto.server.deleteSession` ends a session. A change of the configured password ends all of them.
- `refreshSession` gives a new refresh token each time. The one before it works for 2 hours more.
- `createSession` has a limit for wrong passwords: 10 in 5 minutes from one address, and 100 from all addresses.

What to do: sign in again one time after the update, because the older tokens name no session.
