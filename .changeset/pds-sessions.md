---
"@dwk/atproto-pds": minor
"@dwk/server": minor
---

- `com.atproto.server.deleteSession` ends a session. A change of the configured password ends all of them.
- `refreshSession` gives a new refresh token each time. The one before it works for 2 hours more.
- `createSession` has a limit for wrong passwords: 10 in 5 minutes from one address, and 1000 from all addresses.
- `@dwk/server`: `clientAddressHeader` names the header in which your proxy gives the address of the client. The handlers get it as `cf-connecting-ip`, and never the one that a client sends.

What to do: sign in again one time after the update, because the older tokens name no session.
