---
"@dwk/activitypub": patch
---

A document with more than 100 levels is not stored. The inbox answers `400`, and the profile of such an account is not kept. The database cannot read a row like that, so one stopped searches and other calls. The first start deletes such profiles from the cache.
