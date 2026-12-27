---
"@dwk/webauthn": major
"@dwk/vc": major
---

**Breaking:** with no `authorize` option, `@dwk/webauthn` refuses each registration, and `@dwk/vc` refuses each issue and status request, with `401`. Before, they allowed all. Sign-in with a passkey, verification and the status lists stay open. A site that uses these calls must set one line:

- `@dwk/webauthn`: `authorize: (op, request) => op.startsWith("authenticate/") || hasSession(request)`
- `@dwk/vc`: `authorize: (_op, request) => hasSession(request)`

`hasSession` is the check of your site. If your Worker already checks the caller before these handlers, `authorize: () => true` keeps the old behavior. The startup warning of `@dwk/webauthn` is now `webauthn.config.registration_closed`.
