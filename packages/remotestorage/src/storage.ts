/**
 * The per-account Durable Object: the single-threaded consistency authority for
 * one remoteStorage vault.
 *
 * The stateless front door (`handler.ts`) authenticates the bearer token and
 * enforces per-module scopes at the edge, then forwards already-authorized
 * requests here, where Cloudflare guarantees one thread per account. Everything
 * that must be strongly consistent — document GET/PUT/DELETE, conditional
 * (`If-Match`/`If-None-Match`) writes, document↔folder conflict detection, the
 * virtual folder listing and its aggregate ETag, and R2 copy-on-write through
 * `@dwk/store` — happens here. This object reuses `@dwk/store` exactly as
 * `@dwk/solid-pod` does (same library, same storage primitives); the only Solid
 * facility it leans on beyond the blob tier is the generic `list(prefix)`
 * projection. Consumers bind this class as a Durable Object namespace.
 */

import { DurableObject } from "cloudflare:workers";

import {
  createStore,
  d1OrphanSink,
  forwardOrphans,
  PreconditionFailedError,
  type Store,
  type WriteOptions,
} from "@dwk/store";

import { INTERNAL_HEADERS, type RemoteStorageEnv } from "./config.js";
import { canonicalKey } from "./encoding.js";
import {
  buildFolderModel,
  FOLDER_DESCRIPTION_TYPE,
  hashSignature,
  renderFolderDescription,
} from "./folder.js";
import { RemoteStorageLogEvent } from "./log.js";
import { isFolderPath } from "./scope.js";

/** Config the front door forwards to the DO (everything else is per-request). */
interface ForwardedConfig {
  readonly maxInlineBytes?: number;
}

function text(
  status: number,
  body: string,
  headers: HeadersInit = {},
): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...headers },
  });
}

/**
 * A document↔folder name collision detected **inside** the write transaction
 * (via the store `guard`). Thrown so the write rolls back atomically and the
 * caller maps it to `409`, closing the TOCTOU window between the pre-check and
 * the commit that a plain read-then-write would leave open.
 */
class ConflictError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "ConflictError";
  }
}

/** Recorded in the Durable Object once every stored key is canonical. */
const CANONICAL_KEYS = "canonical-keys";

/** How long to wait before orphans that `GC_DB` did not take are sent again. */
const ORPHAN_RETRY_MS = 5 * 60_000;

export class RemoteStorageObject extends DurableObject<RemoteStorageEnv> {
  #store: Store | null = null;
  #canonicalKeys: Promise<void> | null = null;

  /**
   * Lazily build the store with the front-door's offload threshold. Built
   * once per isolate and cached: `maxInlineBytes` is taken from whichever
   * request happens to construct the store first, on the assumption that a
   * single composition's config is stable for the life of the DO instance
   * (the front door passes the same `maxInlineBytes` on every request in
   * practice). A composition that varies it per-request would not see later
   * values take effect until the isolate is evicted and rebuilt.
   */
  #getStore(config: ForwardedConfig): Store {
    if (this.#store === null) {
      this.#store = createStore(this.ctx, this.env, {
        ...(config.maxInlineBytes !== undefined
          ? { maxInlineBytes: config.maxInlineBytes }
          : {}),
      });
    }
    return this.#store;
  }

  /** Whether this account has the tables of `@dwk/store`. */
  #hasStore(): boolean {
    return (
      this.#store !== null ||
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE name = 'resources'")
        .toArray().length > 0
    );
  }

  /**
   * Rename the keys of an earlier version, which stored a path as it came. Runs
   * once for each account, before it serves a request. When two keys were
   * spellings of one name, the document that was written last stays.
   *
   * It is safe to stop and run again: the old key goes only after the copy.
   */
  async #canonicalizeKeys(store: Store): Promise<void> {
    // A table and not `storage.get`, which is not in the host contract.
    const { sql } = this.ctx.storage;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS remotestorage_migrations (name TEXT PRIMARY KEY)",
    );
    const done = sql
      .exec(
        "SELECT name FROM remotestorage_migrations WHERE name = ?",
        CANONICAL_KEYS,
      )
      .toArray();
    if (done.length > 0) return;
    for (const { key, modifiedAt } of store.list("/")) {
      const canonical = canonicalKey(key);
      if (canonical === key) continue;
      const current = store.head(canonical);
      if (current === null || current.modifiedAt < modifiedAt) {
        const blob = await store.readBlob(key);
        if (!blob) continue;
        await store.putBlob(canonical, blob.stream, {
          contentType: blob.contentType,
        });
      }
      store.delete(key);
    }
    await this.#drainOrphans(store);
    sql.exec(
      "INSERT OR IGNORE INTO remotestorage_migrations (name) VALUES (?)",
      CANONICAL_KEYS,
    );
  }

  override async fetch(request: Request): Promise<Response> {
    const config: ForwardedConfig = (() => {
      const raw = request.headers.get(INTERNAL_HEADERS.config);
      if (!raw) return {};
      try {
        return JSON.parse(raw) as ForwardedConfig;
      } catch {
        return {};
      }
    })();

    // Anyone can read `/public/` of any account name, so a read makes no tables
    // for an account that never stored something.
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      !isFolderPath(new URL(request.url).pathname) &&
      !this.#hasStore()
    ) {
      return text(404, "Not Found");
    }

    const store = this.#getStore(config);
    // Every request waits for the same run. A run that failed starts again with
    // the next request.
    this.#canonicalKeys ??= this.#canonicalizeKeys(store).catch((error) => {
      this.#canonicalKeys = null;
      throw error;
    });
    await this.#canonicalKeys;
    const url = new URL(request.url);
    // Keep the path percent-encoded: decoding `%2F` would conflate it with a
    // real separator and corrupt store keys.
    const path = url.pathname;
    const method = request.method.toUpperCase();

    try {
      switch (method) {
        case "HEAD":
        case "GET":
          return isFolderPath(path)
            ? await this.#readFolder(store, path, request, method === "HEAD")
            : await this.#readDocument(store, path, request, method === "HEAD");
        case "PUT":
          return await this.#putDocument(store, path, request);
        case "DELETE":
          return await this.#deleteDocument(store, path, request);
        default:
          return text(405, "Method Not Allowed", { allow: ALLOW });
      }
    } catch (error) {
      if (error instanceof PreconditionFailedError) {
        return text(412, "Precondition Failed");
      }
      if (error instanceof LengthRequiredError) {
        return text(411, "Length Required");
      }
      // The DO cannot reach the front door's injected Logger/Metrics across
      // the stub.fetch() boundary (functions don't survive the JSON.stringify
      // config already crosses it with) — reproduce @dwk/log's consoleLogger
      // record shape so an unexpected storage error is still visible via
      // `wrangler tail` instead of vanishing into a bare rethrow.
      console.error(
        JSON.stringify({
          level: "error",
          event: RemoteStorageLogEvent.StorageError,
          time: new Date().toISOString(),
          method,
        }),
      );
      throw error;
    }
  }

  // -- document read ---------------------------------------------------------

  async #readDocument(
    store: Store,
    path: string,
    request: Request,
    headOnly: boolean,
  ): Promise<Response> {
    const meta = store.head(path);
    if (!meta) return text(404, "Not Found");

    const ifNoneMatch = request.headers.get("if-none-match");
    if (ifNoneMatch && ifNoneMatchSatisfied(ifNoneMatch, meta.etag)) {
      return new Response(null, {
        status: 304,
        headers: { etag: meta.etag, "cache-control": CACHE_CONTROL },
      });
    }

    const blob = await store.readBlob(path);
    // A non-blob pointer at a document path should not arise (writes always go
    // through the blob tier), but guard rather than stream a null body.
    if (!blob) return text(404, "Not Found");

    const headers = documentHeaders(meta.etag, blob.contentType);
    headers.set("content-length", String(blob.size));
    if (headOnly) {
      await blob.stream.cancel();
      return new Response(null, { status: 200, headers });
    }
    return new Response(blob.stream, { status: 200, headers });
  }

  // -- folder read -----------------------------------------------------------

  async #readFolder(
    store: Store,
    path: string,
    request: Request,
    headOnly: boolean,
  ): Promise<Response> {
    // A folder is virtual: its listing and ETag derive from descendants. An
    // empty/absent folder still answers 200 with a stable ETag (over the empty
    // signature), matching remoteStorage's "folders always exist" model.
    const model = buildFolderModel(path, store.list(path));
    const etag = await hashSignature(model.signature);

    const ifNoneMatch = request.headers.get("if-none-match");
    if (ifNoneMatch && ifNoneMatchSatisfied(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: { etag, "cache-control": CACHE_CONTROL },
      });
    }

    const headers = new Headers({
      etag,
      "content-type": FOLDER_DESCRIPTION_TYPE,
      "cache-control": CACHE_CONTROL,
      allow: ALLOW,
    });
    if (headOnly) return new Response(null, { status: 200, headers });

    const body = JSON.stringify(await renderFolderDescription(model));
    headers.set(
      "content-length",
      String(new TextEncoder().encode(body).length),
    );
    return new Response(body, { status: 200, headers });
  }

  // -- document write --------------------------------------------------------

  async #putDocument(
    store: Store,
    path: string,
    request: Request,
  ): Promise<Response> {
    if (isFolderPath(path)) {
      // A folder path (trailing slash) is not a document; remoteStorage has no
      // verb to create a folder directly (draft §6).
      return text(400, "Cannot PUT a folder", { allow: ALLOW });
    }
    // Document↔folder name collisions are forbidden (draft §6): a path that
    // already has descendants is a folder, and any ancestor that is a document
    // would shadow this one. This is a cheap early reject before we read the
    // body; the authoritative check runs again inside the write transaction (the
    // store `guard`), since a concurrent PUT to a related path could otherwise
    // slip a collision in between this read and the commit.
    const conflict = this.#conflict(store, path);
    if (conflict) return text(409, conflict, { allow: ALLOW });

    const existed = store.head(path) !== null;
    try {
      await this.#writeBody(store, path, request, {
        ifMatch: ifMatchOf(request),
        ifNoneMatch: ifNoneMatchOf(request),
      });
    } catch (err) {
      if (err instanceof ConflictError) {
        return text(409, err.reason, { allow: ALLOW });
      }
      throw err;
    }
    await this.#drainOrphans(store);

    const meta = store.head(path);
    const headers = new Headers({ allow: ALLOW });
    if (meta) headers.set("etag", meta.etag);
    return new Response(null, { status: existed ? 200 : 201, headers });
  }

  // -- document delete -------------------------------------------------------

  async #deleteDocument(
    store: Store,
    path: string,
    request: Request,
  ): Promise<Response> {
    if (isFolderPath(path)) {
      return text(400, "Cannot DELETE a folder", { allow: ALLOW });
    }
    const meta = store.head(path);
    if (!meta) {
      // No document has any ETag, so an `If-Match` fails (RFC 9110 §13.1.1).
      return ifMatchOf(request) === undefined
        ? text(404, "Not Found")
        : text(412, "Precondition Failed");
    }

    const oldEtag = meta.etag;
    store.delete(path, { ifMatch: ifMatchOf(request) });
    await this.#drainOrphans(store);

    // The emptied parent folders simply vanish — they are virtual. The deleted
    // document's ETag is returned for clients that track it (draft §6).
    return new Response(null, {
      status: 200,
      headers: { etag: oldEtag, allow: ALLOW },
    });
  }

  // -- helpers ---------------------------------------------------------------

  /**
   * Detect a document↔folder name collision for a PUT to `path`. Returns a
   * human-readable reason, or `null` when the write is unobstructed:
   *  - `path` already has descendants ⇒ it is a folder, not a document;
   *  - an ancestor segment is itself a stored document ⇒ it would shadow `path`.
   */
  #conflict(store: Store, path: string): string | null {
    if (store.list(`${path}/`).length > 0) {
      return "A folder already exists at this path";
    }
    let slash = path.indexOf("/", 1);
    while (slash !== -1) {
      const ancestor = path.slice(0, slash);
      if (ancestor.length > 0 && store.head(ancestor) !== null) {
        return "A document already exists at an ancestor path";
      }
      slash = path.indexOf("/", slash + 1);
    }
    return null;
  }

  /**
   * Forward any blob keys the store outboxed (copy-on-write displacements and
   * deletes) into the shared D1 GC table, so the out-of-band cron can reclaim
   * them without waking this DO. No-op when `GC_DB` is not bound.
   */
  async #drainOrphans(store: Store): Promise<void> {
    if (!this.env.GC_DB) return;
    try {
      await forwardOrphans(store, d1OrphanSink(this.env.GC_DB));
    } catch (error) {
      // The write is committed, so the answer is still success. The outbox keeps
      // what D1 did not take, and the alarm (or the next write) sends it again.
      console.warn(
        JSON.stringify({
          level: "warn",
          event: RemoteStorageLogEvent.OrphansNotForwarded,
          time: new Date().toISOString(),
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
      await this.ctx.storage.setAlarm(Date.now() + ORPHAN_RETRY_MS);
    }
  }

  /** Set only when {@link forwardOrphans} failed. */
  override async alarm(): Promise<void> {
    // The offload threshold is for writes. Do not keep a store without it.
    await this.#drainOrphans(this.#store ?? createStore(this.ctx, this.env));
  }

  /**
   * Write a request body as a document blob without ever buffering an oversized
   * body in the DO. A body known (by `Content-Length`) to exceed the offload
   * ceiling is streamed straight to R2; a small or undeclared body is probed up
   * to the ceiling (trusting nothing) and written from memory, while a probe
   * that overflows an undeclared length is rejected `411` rather than buffered.
   */
  async #writeBody(
    store: Store,
    path: string,
    request: Request,
    preconditions: Pick<WriteOptions, "ifMatch" | "ifNoneMatch">,
  ): Promise<void> {
    const contentType =
      request.headers.get("content-type")?.trim() || "application/octet-stream";
    const declared = parseContentLength(request.headers.get("content-length"));

    // Re-run the document↔folder collision check inside the write transaction:
    // between the caller's pre-check and this commit, a concurrent PUT to a
    // parent/child path could have created the very folder/document that would
    // shadow this one. Throwing rolls the write back (and outboxes any staged
    // blob), so two racing PUTs can't both commit into a collision (draft §6).
    const guard = () => {
      const conflict = this.#conflict(store, path);
      if (conflict) throw new ConflictError(conflict);
    };

    if (declared !== null && declared > store.maxInlineBytes) {
      await store.putBlob(path, request.body ?? new Blob([]), {
        contentType,
        ...preconditions,
        guard,
      });
      return;
    }

    const peeked = await readUpToLimit(request.body, store.maxInlineBytes);
    if (peeked.kind === "overflow") throw new LengthRequiredError();
    await store.putBlob(path, peeked.bytes, {
      contentType,
      ...preconditions,
      guard,
    });
  }
}

// ---------------------------------------------------------------------------
// Module-level helpers
// ---------------------------------------------------------------------------

const ALLOW = "GET, HEAD, PUT, DELETE, OPTIONS";

/**
 * The draft (§6) wants `no-cache`. `no-transform` keeps Cloudflare from
 * compressing the body: that turns the strong ETag into a weak one and takes
 * `Content-Length` away, and with a weak ETag an app's `If-Match` never holds.
 */
const CACHE_CONTROL = "no-cache, no-transform";

/** Headers common to document responses. */
function documentHeaders(etag: string, contentType: string): Headers {
  return new Headers({
    etag,
    "content-type": contentType || "application/octet-stream",
    "cache-control": CACHE_CONTROL,
    allow: ALLOW,
    // User-supplied bytes served back with a user-supplied content type are a
    // stored-XSS vector on public/shared-origin deployments; nosniff stops the
    // browser from re-interpreting a mislabeled document as HTML/script.
    "x-content-type-options": "nosniff",
    // A real HTML or SVG document still opens as one, but in an origin of its
    // own and with no scripts. Apps read documents with `fetch`, which this
    // does not touch.
    "content-security-policy": "sandbox",
  });
}

/**
 * Whether a stored `etag` satisfies an `If-None-Match` header (RFC 7232 §3.2).
 * `*` matches any current representation; otherwise the comma-separated entity
 * tags are compared with the weak comparison function (the `W/` prefix ignored).
 */
function ifNoneMatchSatisfied(header: string, etag: string): boolean {
  if (header.trim() === "*") return true;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  const target = opaque(etag);
  return header.split(",").some((tag) => {
    const candidate = opaque(tag);
    return candidate.length > 0 && candidate === target;
  });
}

function ifMatchOf(request: Request): string | undefined {
  return request.headers.get("if-match") ?? undefined;
}

function ifNoneMatchOf(request: Request): string | undefined {
  return request.headers.get("if-none-match") ?? undefined;
}

/** The outcome of {@link readUpToLimit}: a fully-buffered body or an overflow signal. */
type PeekedBody =
  | { readonly kind: "buffered"; readonly bytes: Uint8Array }
  | { readonly kind: "overflow" };

/** Concatenate read chunks into one `Uint8Array` of `total` bytes. */
function concatChunks(
  chunks: readonly Uint8Array[],
  total: number,
): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Parse a `Content-Length` header into a non-negative integer, or `null` when
 * absent or malformed (treated as "length unknown").
 */
function parseContentLength(header: string | null): number | null {
  if (header === null || !/^\d+$/.test(header)) return null;
  const value = Number(header);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Read at most `limit` bytes from `body` to classify an undeclared-length body
 * without buffering an oversized one. Returns the buffered bytes when the body
 * ends within `limit`; signals `overflow` (cancelling the body) the moment it
 * exceeds `limit`. A body of exactly `limit` bytes still fits.
 */
async function readUpToLimit(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<PeekedBody> {
  if (!body) return { kind: "buffered", bytes: new Uint8Array(0) };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { kind: "buffered", bytes: concatChunks(chunks, total) };
    chunks.push(value);
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return { kind: "overflow" };
    }
  }
}

/** Thrown by `#writeBody` when an unsized body is too large to buffer or stream (→ 411). */
class LengthRequiredError extends Error {}
