---
"@dwk/mastodon-api": patch
---

A post gives its hashtags in `tags`, with the name and the address of each one. Before, the list was always empty, so Ice Cubes did not show the hashtags at the end of a post, and Tusky opened a hashtag in the browser.

This server has no hashtag timeline yet (#690). Until it has one, an app that opens a hashtag there gets an error. For Tusky, that error replaces the web page of the hashtag.
