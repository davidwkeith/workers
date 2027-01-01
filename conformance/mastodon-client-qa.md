# Mastodon-compatible client API — QA runbook

Manual acceptance test for `@dwk/mastodon-api` phase 3 (issue #350),
companion to [`pixelfed-qa.md`](./pixelfed-qa.md) — this is the read path
that runbook's step 4 could only confirm indirectly (no way for a real
client to browse notifications; see `spec/mastodon-client-api.md`'s
Motivation section). Run this doc, record results here, then update
`status.json` per the last section.

## Scope

- **In scope:** app registration, OAuth round-trip (`verify_credentials`
  renders the owner profile), home timeline rendering (media, content
  warning, alt text), notifications rendering a real like + reply.
- **Out of scope:** Follow notifications — `GET /api/v1/notifications` only
  returns `favourite`/`reblog`/`mention`, because incoming Follows are not
  persisted in the inbox. This remains a documented fidelity gap, not a bug
  to file. Also out of scope for this run: posting or any write action, and live
  updates. Both are goals of the package now
  ([Full support](../spec/mastodon-client-api.md#full-support)).
- **Descoped 2026-07-23: the official Pixelfed app.** Its login preflight
  (`loginPreflightCheck` in
  [pixelfed-rn `src/requests.ts`](https://github.com/pixelfed/pixelfed-rn/blob/main/src/requests.ts))
  fetches the Pixelfed-proprietary path `/api/nodeinfo/2.0.json` (not the
  `/.well-known/nodeinfo` discovery this target correctly serves), then
  requires `software.version >= 0.12.3` and `software.name === "pixelfed"`,
  refusing everything else with "this app is only compatible with Pixelfed."
  The app is Pixelfed-server-only **by design** — the same wall GoToSocial
  deployments hit — and getting past it would mean advertising a nodeinfo
  document that misrepresents this server as Pixelfed, with further
  Pixelfed-specific breakage likely (`verify_credentials?_pe=1` entity
  extensions). The `pixelfed-app` target is therefore recorded
  `"not-applicable"` in `status.json`, not `"failing"`: the server's
  Mastodon-API surface is never exercised. Generic Mastodon clients
  (Tusky; web clients as a stretch) remain the matrix.
- **Re-checked 2026-07-27 (issue #449):** `loginPreflightCheck` in
  [pixelfed-rn `src/requests.ts`](https://github.com/pixelfed/pixelfed-rn/blob/main/src/requests.ts)
  on `main` is unchanged — still fetches `/api/nodeinfo/2.0.json` and still
  hard-requires `software.name === "pixelfed"`. The `not-applicable` call
  stands.

## Environment

|                   |                                                               |
| ----------------- | ------------------------------------------------------------- |
| Target instance   | `conformance.dwk.io`                                          |
| Target actor      | `https://conformance.dwk.io/users/conformance`                |
| Test client 1     | ~~Pixelfed's own app~~ — descoped 2026-07-23 (see Scope)      |
| Test client 2     | Tusky                                                         |
| Test client 3     | Ice Cubes (iOS; substitute row added 2026-07-23)              |
| Prerequisite data | The like + reply from `pixelfed-qa.md` step 4 (or equivalent) |

## Prerequisites

- [ ] `pixelfed-qa.md` has been run at least once against this target, so
      the actor's inbox already holds a `Like` and a reply `Create` from a
      real Pixelfed account (step 4 of that runbook). If not, repeat that
      step first — this runbook's Step 3 depends on it.
- [ ] Tusky (or a substitute generic Mastodon client) installed and ready
      to add an account.

## Procedure

### Step 1 — Register and log in from each client

1. In the client, add a new account with instance `conformance.dwk.io`.
2. Complete the OAuth sign-in. The conformance target sends the browser to
   `/auth/login`: sign in through Cloudflare Access as the owner, check the
   scopes, and select **Approve**. The browser then goes back to the client
   with `code`/`state`. (Runs before 2026-12-24 used a password page,
   `/mastodon-consent`.)
3. Confirm the client shows the owner's profile
   (`GET /api/v1/accounts/verify_credentials`).

- [ ] **Pass** (Pixelfed app) — N/A, descoped (see Scope): the app's
      preflight rejects any non-Pixelfed server before OAuth starts
      ("This server is not compatible or is unavailable", 2026-07-23 run)
- [x] **Pass** (Tusky, 2026-07-27) — registration against `conformance.dwk.io`,
      the `/mastodon-consent` password page, and `verify_credentials` all
      completed; the owner profile rendered (see Quirks below re: the blank
      avatar)
- [x] **Pass** (Ice Cubes, 2026-07-23) — registration, consent, and
      `verify_credentials` completed; the owner profile rendered
- [ ] **Fail** — note what happened: **************\_\_\_\_**************

### Step 2 — Home timeline renders

Prerequisite: the actor has at least one received `Create`/`Announce` in
its inbox (reuse `pixelfed-qa.md`'s follow + publish steps against a second
test account, or any existing federated content).

1. Open the client's home timeline for the `conformance.dwk.io` account.
2. Confirm the published post(s) from `pixelfed-qa.md` step 2 (or any other
   federated content) render, including media, content warning, and alt
   text where present. Confirm the remote display name/avatar render after
   the actor-profile hydration alarm has run.
3. Confirm at least one post published by the target actor itself also appears
   in home, with reply/favourite/reblog counts when the corresponding inbound
   activity exists.

- [x] **Pass** (Tusky, 2026-07-27) — the "Content warning test" post renders
      with `Show more`/`Show less` toggling the CW'd text, media hidden
      behind a "Sensitive content" tap-to-reveal (Tusky's own media-privacy
      default, separate from CW), and the image's `ALT` badge opens to show
      the real alt text
- [x] **Pass** (Ice Cubes, 2026-07-23) — timeline renders with media/CW/alt
      text and hydrated account details as expected
- [x] **Pass** (Tusky, 2026-07-27) — the same CW post shows a reply count of
      1 on the owner's own profile posts tab (`accounts/:id/statuses`)
- [x] **Pass** (Ice Cubes, 2026-07-23) — the owner's own posts and available
      interaction counters render (favourite count visible on the Lemmy
      federation post; profile posts tab loads via the new
      `accounts/:id/statuses` route after the #388 fixes deployed)
- [ ] **Fail** — note what's missing: **************\_\_\_\_**************

### Step 3 — Notifications render the pixelfed-qa step-4 like + reply

Using the same Pixelfed test account from `pixelfed-qa.md` step 4 (which
liked and replied to a post), confirm both now render as notifications in
the client's notifications view:

- [x] **Pass** (Tusky, 2026-07-27) — "dwk favorited your post" from
      `@dwk@pixelfed.social` renders as a favourite notification
- [x] **Pass** (Ice Cubes, 2026-07-23) — the `Like` renders as a favourite
      notification
- [x] **Pass** (Tusky, 2026-07-27) — the reply ("A billionare needs their
      wealth like a pelican needs a bike") renders inline under a `Reply`
      notification from the same account
- [x] **Pass** (Ice Cubes, 2026-07-23) — the reply renders as a mention
      notification
- [ ] **Fail** — note what's missing: **************\_\_\_\_**************

Do **not** expect a Follow notification here even if the test account also
follows the actor — that's the documented v1 gap (see Scope above), not
something this step is checking for.

## Quirks surfaced (2026-07-23 Ice Cubes run)

Per the phase-3 policy (record → fix → fixture-test), the first Ice Cubes
run surfaced three findings:

1. **"Error while posting: Record not found"** — Ice Cubes composed a post;
   `POST /api/v1/statuses` does not exist (writes are a documented
   non-goal) and 404s with Mastodon's error shape. **Expected, not a bug**
   — don't file this; the client keeps the draft locally.
2. **"Joined December 31, 1969"** — the deployed target's owner `account`
   config lacked `createdAt`, so the entity's epoch fallback rendered as
   1969 in Pacific. Fixed in the conformance target's config (first-deploy
   date).
3. **Profile posts view: "An error occurred"** — Ice Cubes calls
   `GET /api/v1/accounts/:id/statuses`, which didn't exist. Fixed:
   implemented over the new `ownStatuses` backend seam
   (`__client/timeline?source=1`); `accounts/relationships` (previously
   swallowed by the dynamic `accounts/:id` route → 404) and the
   `accounts/:id/{followers,following,featured_tags}` companions now
   answer valid-but-empty pages. All fixture-tested.

## Quirks surfaced (2026-07-27 Tusky run)

1. **No avatar rendered — owner's profile and home timeline both show a
   blank/placeholder image, no broken-image icon.** Root cause: the deployed
   target's `mastodonApi.account` config
   ([`packages/conformance-target/src/config.ts`](../packages/conformance-target/src/config.ts))
   never sets an `avatar`, so `@dwk/mastodon-api`'s entity mapping
   ([`entities.ts`](../packages/mastodon-api/src/entities.ts)) falls back to
   the documented 1×1 transparent-PNG placeholder (avatar/header are
   required fields some clients crash without). **Expected, not a bug** —
   don't file this; if a more realistic-looking QA run is wanted later, set
   a real `avatar` URL in the conformance target's config, but nothing in
   `@dwk/mastodon-api` needs to change.

## Quirks surfaced (2026-12-23 Ice Cubes on macOS, dwk.io)

Not a full run of this procedure: the owner signed in to a live site that
follows about 140 accounts.

1. **Home timeline: "An error occurred while loading posts"** — the server
   answered `200`, but the page held posts with a link preview. Mastodon
   federates a preview as an attachment with an `href` and no `url`
   (`{ type: "Link", href }`), and `media_attachments` then had an entry with
   `url: ""`. Ice Cubes decodes that field as a Swift `URL`, which refuses an
   empty string, so it dropped the whole page. Fixed: attachments without an
   absolute http(s) `url` are left out. Fixture-tested.
2. **Pictures from Mastodon do not show** (found in the code and the stored
   posts, not yet seen in the app) — Mastodon federates every picture as
   `Document` with the kind in `mediaType`. It rendered as `"unknown"`, which
   Ice Cubes skips. Fixed: `mediaType` decides for a `Document`.
3. **Posts show the current time** (found the same way) — Mastodon federates
   `published` without milliseconds, and Ice Cubes parses only dates that have
   them. Fixed: `created_at` always has milliseconds, in UTC.
4. **A followed account's profile shows zeros, "Joined December 31, 1969", no
   posts, and a spinner that does not end** — `accounts/relationships` was a
   stub that answered `[]`, and Ice Cubes waits for the relationship before it
   shows the follow button. The counts and the date were fixed values, and
   `accounts/:id/statuses` was always empty for a remote account. Fixed: real
   relationships, the counts and join date from the remote server (read in the
   background), and the posts that this server already holds. Fixture-tested;
   not yet seen in the app.
5. **An opened post closes at once** (found in the server log and the app's
   source) — Ice Cubes asks for `statuses/:id/context` with each post it
   opens, and goes back when the answer is `404`. The route did not exist.
   Fixed: it answers the held posts of the thread. Fixture-tested.

## Quirks surfaced (2026-12-24 Ice Cubes on macOS, dwk.io)

1. **"Joined December 31, 1969" on the profile of `conformance.dwk.io`, seen
   from another site** — the actor document had no `published`, and a remote
   account without one got the epoch. Fixed: `actor.published` in
   `@dwk/activitypub`, set for the target, and the day of the first contact for
   a server that sends no date. Fixture-tested; not yet seen in the app.

## Lists of followers (not run yet)

On 2026-12-24, Ice Cubes on a Mac showed "Followers 24" and "No accounts found":
the count was real, and the list was always empty. In Ice Cubes, signed in as the
owner:

- [ ] Open your own profile, then the followers and the followed accounts: the
      same accounts as the count says, with names and pictures.
- [ ] Open the followers of an account on another server that shows them. Scroll
      to the end: more accounts come, and the list ends.
- [ ] Tap an account that this site did not know: the profile opens. The counts
      are right when you open it again.
- [ ] Open the followers of an account that hides them: an empty list, no error.
- [ ] Write a private note on a profile, and open the profile again: the note is
      there.

## Lists (not run yet)

In Ice Cubes, and then in Tusky, with `allowWrites` on:

- [ ] Make a list, and add two accounts that you follow. Open the list: it shows
      only their posts, and older ones when you scroll.
- [ ] Open the list to edit it: both accounts are there. Remove one: its posts go.
- [ ] Set the list to show no replies: a reply to another person goes, and a reply
      to you stays.
- [ ] Make the list exclusive: its accounts are not in the home timeline any more.
- [ ] Unfollow an account in the list: it is not in the list any more.
- [ ] Boosts are not in the list. **Expected, not a bug**: they are not in the home
      timeline either.
- [ ] Delete the list. The accounts are in the home timeline again.

## Reports (not run yet)

Use a second account of your own, on a Mastodon server where you can read the
reports. Never report a real person as a test. With `allowWrites` on:

- [ ] In Tusky, report the second account with one post and a comment, and forward
      it: its server shows one report, with the comment and the post.
- [ ] That report names your domain as the sender. **Expected, not a bug**: the app
      calls it anonymized, but this server has only your account to sign with.
- [ ] Report it again and do not forward it: its server shows nothing new.
- [ ] In Ice Cubes, report a post: the app closes the form with no error. Nothing
      goes to the other server. **Expected, not a bug**: Ice Cubes does not ask for
      that.
- [ ] Your outbox and your profile do not show a report.

## Direct messages (not run yet)

In Ice Cubes (Messages), and then in Tusky (Direct messages), with `allowWrites`
on and a second account on another server:

- [ ] After the upgrade, the direct messages from before are there, and none is
      marked as new.
- [ ] Send yourself a direct message from the other account: it is at the top, and
      marked as new. Open it: the mark goes, and does not come back after you start
      the app again.
- [ ] Answer in the app: the answer is in the same conversation.
- [ ] Send a direct message that names a third account too: it is a conversation of
      its own, with both accounts.
- [ ] Remove a conversation. Its posts are still in the thread. Send another message
      in it: a new conversation shows, with only that message.
- [ ] Mute the other account: its conversation goes. End the mute: it is there again.
- [ ] A public reply and a followers-only post do not show here.
- [ ] A new message shows only after you load the list again. **Expected, not a
      bug**: live updates are a separate task.

## Scheduled posts (not run yet)

In Tusky and then in Phanpy, with `allowWrites` on. Ice Cubes cannot schedule a post
on the server. Another account on a Mastodon server follows the owner.

- [ ] Write a post with a picture, and schedule it for 10 minutes from now. It is in
      the list of scheduled posts, and not on the profile.
- [ ] After that time it is in the home timeline of the other account, one time, with
      the picture. It is no longer in the list of scheduled posts.
- [ ] Schedule a post, and change its text and its time in the app: only the new one
      is in the list, and only that one goes out.
- [ ] Schedule a post for 6 minutes from now, and delete it: it never goes out.
- [ ] Schedule a post for 2 minutes from now: the app does not permit it, or shows
      "The scheduled date must be in the future".

## Featured accounts and hashtags (not run yet)

With `allowWrites` on. The source of the apps (read on 2026-12-25) says what each one can
do: Phanpy features hashtags, and shows the menu for accounts only from version 4.4 on,
which this package does not report. Ice Cubes shows the hashtags on a profile, and
cannot change them. We found no such call in Tusky or Elk.

- [ ] In Phanpy, open a hashtag that some of your posts have, and feature it on the
      profile. Feature it a second time from its other spelling: it is there once.
- [ ] Open your own profile in Phanpy and in Ice Cubes: the hashtag shows with the number
      of your public posts.
- [ ] Tap it: only your posts with this hashtag show.
- [ ] In Phanpy, take it off the profile: it is gone in both apps.

## Block a server (not run yet)

With `allowWrites` on, in Tusky (**Mute** and the name of the server, in the menu of
a profile) or Elk. Use a second account on a server where you follow nobody that you
want to keep: the follows with that server end, and do not come back.

- [ ] Block the server of the second account. Its posts and notifications go, and it
      is not a follower any more, here and on its own server.
- [ ] Mention the owner from it: nothing comes.
- [ ] Open its profile: the app shows that the server is blocked.
- [ ] The app's list of blocked servers has the name. End the block there.
- [ ] Mention the owner again: the notification comes. The account must follow again.

## Profile editing (not run yet)

`conformance.dwk.io` sets `editableProfile`, so this can be tested there before
a release. In Ice Cubes: open your own profile, then **Edit profile**.

- [ ] About shows text without HTML tags.
- [ ] Change the name and About (`**bold**`, a link), add a field with a web
      address, and save. The profile then shows the change.
- [ ] Open the screen again: About shows the Markdown, and the fields are there.
- [ ] After 5 minutes, a Mastodon server that follows the account shows the
      change.
- [ ] Choose a new avatar and header: the profile shows them.
- [ ] In an app that can remove a picture (the source of
      [Flare](https://github.com/flaresocialapp/Flare) has it), remove the avatar and
      then the header. The configured picture shows again, or none. After 5 minutes
      the other server shows the same.
- [ ] Privacy, sensitive, private, bot and discoverable do not change. **Expected, not a bug**: an app cannot change these settings here. Private and
      discoverable show what the configuration says.

### Pictures

`conformance.dwk.io` has the `MEDIA` bucket. In Ice Cubes, with a second account
on another server that follows the first:

- [ ] Post a photo that the phone took upright, with alternative text. It shows
      upright in the app and on the other server, with the text there.
- [ ] Save the picture from the other server: its file information has no
      position and no camera.
- [ ] Post four pictures with no words.
- [ ] Post to followers only with a picture: the follower sees both.
- [ ] Delete a post with a picture. After one day, the picture's address answers
      `404`.
- [ ] A video is refused with a message.

## Push notifications (not run yet)

This needs `webPush` in the deployment (`WEB_PUSH_KEY` on `conformance.dwk.io`)
and a real device. In Ice Cubes: **Settings**, then **Push Notifications**.

- [ ] Turn on push notifications. The switches stay on when you open the screen
      again.
- [ ] Close the app. From another account, mention, like, boost and follow the
      owner. Each one gives an alert with the name, and the text of the post.
- [ ] Block that account and mention the owner again: no alert.
- [ ] Turn off one switch: no alert of that type.
- [ ] Sign out of the app: no more alerts.
- [ ] Tap the alert of a mention, a like and a boost: the app opens the post, also
      when the app was closed. The alert of a follow opens the account.
- [ ] An alert has no avatar. **Expected, not a bug**: see `icon` in
      `spec/packages/mastodon-api.md`.
- [ ] The list of notifications shows the owner's post under each like and boost.

Ice Cubes has no button to dismiss a notification. In an app that has one, such as
Tusky:

- [ ] Clear all notifications. They do not come back after a restart of the app,
      and the replies are still in the threads.

## Version 4.3.0 in real apps (2026-12-31 Ice Cubes and Phanpy, dwk.io)

Not a full run of this procedure: the owner used the apps on a live site that reports
version 4.3.0, and looked only at the notifications. The report of the run does not name the device, the
browser or the versions of the apps. All four steps passed:

- [x] Ice Cubes, after a restart: the likes of one post share one line, and no line
      shows two times.
- [x] Ice Cubes: the filter settings in the notifications open, and each one is on
      "accept".
- [x] Phanpy: sign in, open the notifications, and open a group. All its accounts show.
- [x] Phanpy: the notification filter opens with no error.

The link timeline is not tested. Ice Cubes opens it only from a trending link, and this
package never has one (`trends/links` is always empty). Test it with a request to
`GET /api/v1/timelines/link?url=…` and the token of the owner.

The steps did not test a filter that is on, a request, a new notification in an open
app, or the dot on the bell of Phanpy. The next two sections have those.

## Notification policy and requests (run in part)

On 2026-12-31 the settings opened in the two apps (see
[the run](#version-430-in-real-apps-2026-12-31-ice-cubes-and-phanpy-dwkio)). The steps
below are not run yet.

In Ice Cubes, open the filter settings in the notifications. An app shows them only
when the site reports version 4.3.0 or later. Do it again in Phanpy.

- [ ] All settings are on "accept", and the list is the same as before the upgrade.
- [ ] Set the accounts that you do not follow to "filter". Like a post from such an
      account: it is not in the list, there is no alert, and the app shows one request.
- [ ] Open the request: the like shows.
- [ ] Accept it: the like is in the list. A second like goes there at once.
- [ ] Dismiss the request of another account: it goes away. The likes stay on the post.
- [ ] Set the policy to "drop" and like a post from a third account: it shows nowhere.
- [ ] Set all settings back to "accept".

## Grouped notifications (run in part)

On 2026-12-31 the groups showed correctly in Ice Cubes and Phanpy (see
[the run](#version-430-in-real-apps-2026-12-31-ice-cubes-and-phanpy-dwkio)). A step
below without a mark is not run yet.

Ice Cubes, Phanpy and the official Mastodon apps use the groups for their list when the
site reports version 4.3.0 or later. An app that was open before the upgrade can need a
restart to see it.

- [ ] The Metrics view of Ice Cubes shows the same numbers of likes, boosts and
      followers as before. A group counts for the day of its newest notification, so
      a day can get some from the evening before. On the day of the upgrade, some can
      count two times, because the app keeps what it read before.

From two other accounts:

- [ ] Like and boost one post from both. The app shows one line for the likes and one
      for the boosts, with both accounts.
- [ ] Scroll to the end of the list: no line shows two times.
- [ ] Like the post from a third account and pull to refresh: the line goes to the
      top, with three accounts.
- [x] In Phanpy, open a group: all its accounts show. (2026-12-31, dwk.io)
- [ ] Leave Ice Cubes open on the list, and like the post from a fourth account: the
      account comes into the same line, and no second line shows.
- [ ] In Phanpy, open the notifications, and go back to the home timeline: the dot on
      the bell goes away and stays away. Restart Phanpy: there is still no dot.
- [ ] In the Mastodon app for Android, open the notifications: the number on the tab
      goes away.

## Hashtags (not run yet)

In Ice Cubes, and then in Tusky:

- [ ] Tap a hashtag in a post by another account: its posts open, also the owner's.
      The page has fewer posts than on a large server. **Expected, not a bug**: it
      has only what this server holds.
- [ ] Ice Cubes shows the number of posts and participants above the list.
- [ ] Send a followers-only post with the hashtag: it is not on the page.
- [ ] Follow the hashtag. It stays followed after a restart of the app, and it is in
      the list of followed hashtags. The home timeline does not change.
- [ ] Open the local and the federated timeline.

## Server information (not run yet)

The site needs `rules` in its `instance` config.

- [ ] In Ice Cubes, open Settings, then the information about the server: the rules
      are there.
- [ ] In Phanpy, report a post of a test account for a rule: the form offers the rules,
      and sends the report with no error.

No app that we examined (Ice Cubes, Phanpy and Elk) shows the privacy policy, the
extended description, the activity or the directory. Test those with a request.

- [ ] In Ice Cubes, tap a link to a post on another server: it opens in the browser
      and not in the app. **Expected, not a bug**: Ice Cubes opens such a link itself
      only when the server is in `instance/peers`, which is always empty here.

## Likes, boosts, pins and muted threads (not run yet)

The site needs `allowWrites`, a follower on a Mastodon server, and a public post
that an account on that server liked and boosted.

- [ ] Open the post and tap the count of likes, then the count of boosts: the
      account is in both lists.
- [ ] Pin the post: it is at the top of the owner's profile in the app, and after
      some minutes at the top of the profile on the Mastodon server.
- [ ] Pin a followers-only post: the app shows "Only a public or unlisted post can
      be pinned", or has no button for it.
- [ ] Unpin the post: it is no longer at the top of the two profiles.
- [ ] Mute the thread of the post, and reply from the Mastodon server: the reply
      is in the thread, with no notification and no alert.
- [ ] End the mute and reply again: only the second reply gives a notification.

## Polls (not run yet)

The site needs `allowWrites`. The owner follows an account on a Mastodon server, and
that account follows the owner.

- [ ] The other account posts a poll: it is in the home timeline, with its options.
- [ ] Vote. The app shows the results with the vote in them, and offers no second vote.
      After about 3 minutes, the other server shows one vote more.
- [ ] A third account votes in the same poll. After some minutes, the app shows the new
      numbers, and the poll is in the timeline once.
- [ ] Post a poll from the app, with an end after 5 minutes. The other account sees it
      and votes. The owner gets no reply and no notification.
- [ ] After about 3 minutes, a third account sees the vote on its server.
- [ ] After the end, the poll is closed in the app and on the other server.
- [ ] Edit the text of a poll in Ice Cubes: the poll and its votes stay.
- [ ] No notification says that a poll ended. **Expected, not a bug**.

## Quotes (not run yet)

The site needs `allowWrites`. The owner and an account on a Mastodon server (4.5 or
later) follow each other. Elk shows its quote functions for each post that says who can
quote it. Ice Cubes, Phanpy and Mastodon for iOS show theirs only when the server reports
the API version of Mastodon 4.5, which this package does not. Use Elk, and look at the
answers in the others.

- [ ] Quote a public post of the other account. It is pending at first. After some
      seconds the quoted post shows, also on the other server.
- [ ] Quote it with no text of your own.
- [ ] From the Mastodon server, quote a public post of the owner: the server shows the
      quote as approved, and the owner gets one notification.
- [ ] Look at the list of quotes of the post, and take the quote back. The post is no
      longer in the quote, in the app and on the Mastodon server.
- [ ] Set the policy of a post to nobody. The Mastodon server refuses a new quote.
- [ ] On the Mastodon server, take back the owner's quote of the first step: the app
      does not show the post any more.
- [ ] Quote a post of the owner from Misskey: it is in the list, and the app cannot take
      it back. **Expected, not a bug**.

## Live updates (not run yet)

Use Ice Cubes, and Phanpy in a browser. An account that the owner follows is on a
Mastodon server. Do not refresh the app.

- [ ] Open the home timeline, and post from the Mastodon account: the post appears.
- [ ] Edit the post there, and then delete it: the app shows each change.
- [ ] Mention the owner: the notification appears.
- [ ] Leave the app open for some minutes with nothing new, and post again: the post
      still appears.
- [ ] Mute the account and post again: nothing appears.

## Edit a post (not run yet)

Use a post that you sent from an app. Another account on a Mastodon server follows
the owner.

- [ ] Edit the text. The app shows the post once, at its place, marked as edited.
- [ ] The other server shows the new text and the history.
- [ ] Open the history in the app: each version is there.
- [ ] Edit a post with a content warning and two pictures: the editor shows all of
      them. Take one picture away and change the alternative text of the other.
- [ ] Name an account in the new text of a public post: it gets the edit.
- [ ] Edit a followers-only post: it stays followers-only on the other server.
- [ ] Try to edit and to delete a post that came from the site. The app shows an
      error, and the post stays on the other server.

## Collections (not run yet)

Apps show collections only when `api_versions.mastodon` is 10 or higher, which the
package does not report yet. Until then, send the requests with `curl`. Use an account
on a Mastodon 4.6 server.

- [ ] Make a collection with that account. It is `pending`, and then `accepted`.
- [ ] Open your profile on the Mastodon server: it shows the collection with the
      account.
- [ ] Change the name, and take the account out: the Mastodon server shows it.
- [ ] Put the owner in a collection on the Mastodon server: it is accepted there, and
      `accounts/1/in_collections` has it.
- [ ] Leave that collection: the Mastodon server takes the owner out, and cannot add
      the owner again.
- [ ] Delete the collection: it is gone on the Mastodon server.
- [ ] After the package reports the higher version, do the same in Phanpy, and open
      the collections of an account in Ice Cubes.

## Quirks surfaced (2026-12-24 Ice Cubes on iPhone, dwk.io)

Not a full run of this procedure: the owner used the app on a live site. Sign-in
and the home timeline work. These views failed:

1. **Trending** and **Explore** — no route for `trends/*` and `suggestions`.
   Added in #660, not yet seen in the app.
2. **Metrics** shows zeros — no route for `GET /api/v2/notifications`.
   Added in #660, not yet seen in the app.
3. **Search** — no route for `GET /api/v2/search`.
   Added in #661, not yet seen in the app.
4. **Edit profile** — no route for `PATCH /api/v1/accounts/update_credentials`.
   Added in #664, not yet seen in the app.
5. **Unfollow** — no route for `POST /api/v1/accounts/:id/unfollow`.
   Added in #662, not yet seen in the app.

The procedure above does not open these views, so a client could pass it and
still fail there. [`mastodon-client-api/`](./mastodon-client-api/README.md) now
lists each call that is not supported.

## Result

|                    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overall result     | ☐ Tusky passing (2026-07-27). Ice Cubes **failing** since 2026-12-24: sign-in and home work, five other views do not (see Quirks above). Its first run on 2026-07-23 passed steps 1 to 3                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Run date           | 2026-07-23 (Ice Cubes); 2026-07-27 (Tusky); 2026-12-24 (Ice Cubes on iPhone, not a full run); 2026-12-31 (Ice Cubes and Phanpy on dwk.io, only the notifications)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Tester             | David W. Keith                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Notes / follow-ups | Server-side preflight all green. Pixelfed app rejected the instance at its own preflight — root-caused to its Pixelfed-server-only gate and descoped (see Scope; re-confirmed still accurate 2026-07-27). Ice Cubes substituted; its first run surfaced three quirks (see Quirks above), fixed in #388, redeployed, and all three steps then passed end-to-end (re-login required — Ice Cubes caches the login-time account entity, so the stale epoch join date persisted until sign-out/sign-in). Tusky run (2026-07-27, issue #449) against an Android emulator (arm64 AVD, `system-images;android-34;google_apis;arm64-v8a`, Tusky v29.0 sideloaded from GitHub releases) passed all three steps end-to-end with no code changes needed; the only finding (missing avatar) is expected behavior, not a bug — see Quirks above. The run of 2026-12-31 passed its four steps on notifications; it did not open the views that failed on 2026-12-24, so the overall result of Ice Cubes does not change. |

## Recording the result

Fill in the **Result** table above first — date, tester, run notes — before
touching `status.json`. A `"passing"` entry with no corresponding filled-in
run here has no paper trail behind it.

Once every step above passes for a client, record it in
`conformance/status.json`:

```
packages["@dwk/mastodon-api"].suites["mastodon-client-api"].targets.pixelfed-app
  = { "status": "passing", "report": null, "lastRun": "<ISO-8601 timestamp>" }
```

(similarly for `.targets.tusky`). If any step fails, leave the target at
`"pending"` (or set `"failing"` with a note in this doc under **Result** →
Notes) and file a follow-up issue referencing this run.

## Troubleshooting

- **Client can't find the instance / registration fails** — confirm
  `@dwk/mastodon-api` is actually mounted on the deployed target under
  `/api/`, `/oauth/`, and `/.well-known/` (see `catalog.json`'s
  `mastodon-api` worker entry); `POST /api/v1/apps` is open registration
  with no auth, so a failure here usually means a routing/deploy problem,
  not a credentials problem.
- **Consent page never appears / redirects with an error immediately** —
  client/redirect URI mismatch is a `400`, never a redirect (RFC 6749
  §4.1.2.1); check the client registered a redirect URI that exactly
  matches what it sends to `/oauth/authorize`.
- **Login succeeds but the profile is empty/wrong** — `verify_credentials`
  reads the config-injected owner `account`, not backend data; confirm the
  deployed target's `mastodonConfig.account` is set as expected.
- **Home timeline is empty** — confirm the backend is actually wired
  (`createActivitypubMastodonApi`'s `backend` option); with no backend,
  `GET /api/v1/timelines/home` returns `[]` by design, not an error. Also
  confirm the inbox actually has `Create`/`Announce` rows — a bare-IRI
  `Announce` (a plain boost whose `object` is a string, not an embedded
  object) currently renders as an empty-content status rather than the
  boosted post; this is a known gap, not evidence of a missing row.
- **Notifications are missing the like or reply** — confirm
  `pixelfed-qa.md` step 4 actually completed against _this_ target (the
  Like/reply must be in the same actor's inbox this client is reading);
  also double-check you're not mistaking the absent Follow notification
  (expected, see Scope) for a missing favourite/mention.
- **A notification's status body looks stripped of formatting** — expected
  for anything outside the small allowlist (`p`, `br`, `a`, `span`, `b`,
  `strong`, `i`, `em`, `ul`, `ol`, `li`); the sanitizer is fail-safe by
  design (anything it can't confidently parse as one of those tags is
  HTML-escaped, not passed through), so unusual markup degrading to plain
  text is correct behavior, not a bug.
