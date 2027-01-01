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
- `createWebdav` of `@dwk/webdav` maps its `mountPath` to the path of `baseUrl`.
  Before, it left that path out, so `/dav/x` was the resource `/x`. A `mountPath` that
  is not a URL path makes it throw, and a `Destination` outside the mount gives `502`
  instead of `400`. New export: `resolveMountPath`.
- The `Allow` header of the storage root does not name `MOVE` any more, because the
  root cannot be moved.
