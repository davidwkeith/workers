---
"@dwk/atproto-pds": patch
---

Refuse a record that breaks the AT Protocol data model. `createRecord` and
`putRecord` accepted 8 of the 12 incorrect records in the published interop test
files, and answered 500 for the other 4. They now answer 400 `InvalidRequest` and
name the field.

- `$type` must be a non-empty string, and the `$type` of the record must be its
  collection. A record without `$type` gets it from the collection.
- A `blob` must have a `ref` with the `raw` codec, a `mimeType` and a `size`.
- `$link` and `$bytes` must be the only field of their object, and a `$link` must
  use SHA-256 and the `dag-cbor` or `raw` codec.
- A record can have 128 levels of objects and arrays.

The exported `jsonToCbor` applies these checks too, and throws an `XrpcError`. The
rule that `$type` is the collection applies only to `createRecord` and `putRecord`.

Records that are already stored, and imported records, do not change.

`isValidNsid` now accepts a segment that starts with a digit, such as
`org.4chan.lex.getThing`. Only the first segment and the name need a letter.
