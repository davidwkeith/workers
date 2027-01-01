---
"@dwk/micropub": minor
---

An uploaded file is stored with the type of its first bytes, found as the
[WHATWG MIME Sniffing standard](https://mimesniff.spec.whatwg.org/) says, and
not with the type that the client names (#805). A PNG sent as `image/jpeg` now
gets a `.png` address and `image/png`, and a picture sent with no type, or with
`image/jpg`, is no longer served as a download. Files that are already stored do
not change.

**New `400`:** when a client names a type that the media endpoint serves inline
(JPEG, PNG, GIF, WebP, AVIF, MP4 or MP3) and the file is none of these, the
answer is `400 invalid_request` and nothing is stored. This applies to the media
endpoint and to files in a multipart create. Examples are a HEIC picture sent as
`image/jpeg`, and a QuickTime video or an M4A sound sent as `video/mp4`.
