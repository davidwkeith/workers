# Standard.site records with a real account (`standard-site-live`)

No published suite tests a writer of Standard.site records, so a person does this
run on a real site. The records are **public**. Use a site and an account for which
that is right. The conformance target does not mount this package.

You need a deployed site with `@dwk/standard-site`, its scheduled run, one public
article, and the AT Protocol account of its `publication.did`.

| #   | Step                                                                                         | Result                                                                                              |
| --- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 1   | Open the owner's page without a sign-in.                                                     | The site refuses, or asks you to sign in.                                                           |
| 2   | Sign in, and press **Connect the account**.                                                  | Your account's server asks for two record types, and for nothing else.                              |
| 3   | Approve, and wait for a scheduled run.                                                       | The page shows the number of records and no problem.                                                |
| 4   | Enter the address of the article in the [validator](https://site-validator.fly.dev).         | The publication and the document are verified.                                                      |
| 5   | Paste the address into a new post at [main.bsky.dev](https://main.bsky.dev). Do not send it. | The card shows the publication ([how](https://github.com/bluesky-social/atproto/discussions/4978)). |
| 6   | Change the title of the article, and wait for a run.                                         | The record has the new title. [PDSls](https://pdsls.dev) shows it.                                  |
| 7   | Make the article private, and wait for a run.                                                | The record is gone.                                                                                 |
| 8   | Come back after more than two weeks and publish an article.                                  | It gets a record, with no new approval.                                                             |
| 9   | Press **Disconnect**. In Bluesky, open the list of connected apps in the account settings.   | The site is not there.                                                                              |

## Record the result

In `status.json`, set `@dwk/standard-site` → `suites` → `standard-site-live` to
`passing`, with the date in `lastRun`.
