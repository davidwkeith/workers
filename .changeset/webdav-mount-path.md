---
"@dwk/solid-pod": minor
"@dwk/webdav": minor
---

A new pod can be mounted over WebDAV, and the mount can show the files of the pod.

- The storage root is there before the first write, as an empty container, at the
  Solid door and at the WebDAV door. Before, a `PROPFIND` or a `GET` of it gave `404`.
- New setting `mountPath` for `createSolidPodWebdav`: the path of the WebDAV door,
  such as `/dav`. With a pod at `/pod`, `/dav/x` is then the resource `/pod/x`, also in
  an `href`, a `Destination` and an `If`. Without it, nothing changes: the door keeps a
  folder of its own. If that folder has files, move them before you set `mountPath`.
  The README of `@dwk/solid-pod` has the steps.
- **If you use `createWebdav` of `@dwk/webdav` directly with `mountPath`:** it now maps
  `mountPath` to the path of `baseUrl`. This corrects a fault: with `/pod` in `baseUrl`
  and the mount `/dav`, `/dav` was the resource `/pod/`, but `/dav/x` was `/x`, outside
  the storage root. Now `/dav/x` is `/pod/x`. With the mount `/`, `/x` is `/pod/x` too,
  and was `/x`: leave `mountPath` out to keep that. An empty `mountPath`, or one that is
  not a URL path, now throws. With no path in `baseUrl`, all names stay the same.
- A `Destination` outside the mount gives `502` instead of `400`. New export of
  `@dwk/webdav`: `resolveMountPath`.
- A file whose name is not valid UTF-8, such as `100%.txt`, no longer makes the
  `PROPFIND` of its folder fail with `500`.
- The `Allow` header of the storage root does not name `MOVE` any more, because the
  root cannot be moved.
