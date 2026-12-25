---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

Quotes work in Mastodon apps, with the permission of the quoted author ([FEP-044f](https://codeberg.org/fediverse/fep/src/branch/main/fep/044f/fep-044f.md)). With `allowWrites`, you can quote a post (`quoted_status_id` in `POST /api/v1/statuses`) and say who can quote yours (`quote_approval_policy`, or `PUT /api/v1/statuses/:id/interaction_policy`). `GET /api/v1/statuses/:id/quotes` lists who quoted a post, and `POST /api/v1/statuses/:id/quotes/:quoting_status_id/revoke` takes a quote back.

- Another server that asks to quote your post gets its answer at once from the policy of the post. **A new public or unlisted post from an app permits everyone**, as in Mastodon. A post from your site permits nobody until you change that in an app.
- Your quote is `pending` until the author's server answers. Then everyone who has your post gets the permission.
- A quote in a post of someone else shows only after the quoted author's server confirms the permission. Before, it showed without one. Quotes from Misskey and Pleroma have no permission, and show as before.
- A quote of your post is a notification of the type `quote`, also as a push alert. It is in your home timeline only when you follow its author.
- An `Update` that changes only the permission or the policy goes into the post that you see already, and is no second post.
- The first start after the upgrade reads the stored posts once to find their quotes.

`GET <actor>/quote_authorizations/<id>` is a new public address. A Worker that sends only some of the addresses under the actor to `createActivityPub` must send this one too.

For authors of a `MastodonBackend`: new optional members `setQuotePolicy`, `quotes` and `revokeQuote`; `quoteState` and `quoteApproval` in `BackendEntry`; `quotes` in its `interactions`; `quotedStatusId` and `quotePolicy` in `BackendPublishInput`. A backend with `publishStatus` now gets posts with a `quotedStatusId`, and must publish the quote or refuse the post. `NOTIFICATION_TYPES` has `quote`.
