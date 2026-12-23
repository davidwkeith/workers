---
"@dwk/activitypub": minor
---

Tell followers' servers when the actor's profile changes. Before, the new actor document was served but never sent, so Mastodon could show the old profile for about a week. Now the actor's Durable Object keeps the last profile it sent and, when the configured one differs, sends one `Update` with the full actor to each follower's inbox, after the profile has stayed the same for 5 minutes. These `Update`s are never added to the outbox. The first run after the upgrade records the current profile and sends nothing. To send the profile by hand, publish `{ "type": "Update", "object": "<actor IRI>" }` to `POST <actor>/outbox`; this now sends the served actor document and is no longer stored in the outbox. New log event: `activitypub.profile.update`.
