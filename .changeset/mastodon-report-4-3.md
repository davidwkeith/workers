---
"@dwk/mastodon-api": minor
"@dwk/activitypub": minor
---

The site reports Mastodon version 4.3.0, and `2` in the new `api_versions.mastodon`. It was 4.2.0. Apps read this and then use what the last changes added:

- Ice Cubes, Phanpy and the official Mastodon apps show the notifications in groups.
- Ice Cubes and Phanpy show the settings of the notification filter, and the requests.
- Phanpy gets the posts above the replies in a timeline in one call.

An app that is open during the upgrade can need a restart to see the new version.

New fields: `group_key` on each notification, also on a live one; `indexable` and `hide_collections` on accounts; `icon` on the instance, always empty.

Fixed: Phanpy cannot hold the id of a notification exactly, so one that you read could stay unread.

For authors of a `MastodonBackend`: give each notification its `groupKey`, the `key` of its group in `notificationGroups`. Without it, Ice Cubes shows a live notification on a line of its own.
