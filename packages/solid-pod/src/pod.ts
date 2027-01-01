/**
 * The per-pod Durable Object: the single-threaded consistency, authz, and
 * notification authority for one Solid Pod.
 *
 * The stateless front door (`handler.ts`) authenticates at the edge and hands
 * the verified agent facts to this object via internal headers; everything that
 * must be strongly consistent — LDP verbs, WAC, N3 Patch, `If-Match` writes,
 * DPoP `jti` replay, R2 copy-on-write through `@dwk/store`, and WebSocket
 * notifications — happens here, where Cloudflare guarantees a single thread per
 * pod. Consumers bind this class as a Durable Object namespace.
 */

import { DurableObject } from "cloudflare:workers";

import { DEFAULT_MAX_AGE_SECONDS } from "@dwk/dpop";
import {
  parse as parseRdf,
  serialize as serializeRdf,
  quadToStored,
  storedToQuad,
  formatForMediaType,
  type Quad,
  type StoredQuad,
  type StoredTerm,
} from "@dwk/rdf";
import {
  createStore,
  d1OrphanSink,
  forwardOrphans,
  PreconditionFailedError,
  type ResourceMeta,
  type Store,
  type WriteOptions,
} from "@dwk/store";
import { discoverInboxIris, inboxLinkHeader } from "@dwk/ldn/discovery";
import type { AccessMode } from "@dwk/wac";

import { INTERNAL_HEADERS, type SolidPodEnv } from "./config.js";
import { PodOutcome, SolidPodLogEvent } from "./log.js";
import {
  ancestorContainers,
  auxiliaryPaths,
  childKey,
  hasReservedAuxiliarySuffix,
  isAclPath,
  isContainer,
  parentContainer,
  resourceForAcl,
  resourceForAuxiliary,
  toIri,
} from "./ldp.js";
import {
  createWebdav,
  parseIfHeader,
  resolveLockPolicy,
  submittedLockTokens,
  CollectionNotEmpty as WebdavCollectionNotEmpty,
  PreconditionFailed as WebdavPreconditionFailed,
  ResourceConflict as WebdavResourceConflict,
  CredentialStore,
  LockStore,
  PropertyStore,
  type ResourceBody,
  type ResourceStat,
  type WebdavBackend,
  type WebdavHandler,
  type WebdavMode,
  type WritePreconditions,
  type WriteOutcome,
} from "@dwk/webdav";

import { negotiateMediaType, type Negotiated } from "./negotiation.js";
import {
  parsePatch,
  PatchConstraintError,
  PatchProblem,
  resolvePatch,
} from "./patch.js";
import { authorize, grantedModes } from "./wac.js";

const LDP = "http://www.w3.org/ns/ldp#";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const ACTIVITYSTREAMS = "https://www.w3.org/ns/activitystreams";

// Pseudo-codes the runtime reports for how a connection ended but that the
// WebSocket spec forbids sending back to the peer via `ws.close()`.
const RESERVED_CLOSE_CODES = new Set([1004, 1005, 1006, 1015]);

/**
 * How long a write's DPoP `jti` is remembered for replay rejection. `@dwk/dpop`
 * accepts a proof whose `iat` lands anywhere in `±DEFAULT_MAX_AGE_SECONDS` of
 * now (`auth.ts` does not override `maxAgeSeconds`), so a single proof stays
 * cryptographically acceptable across a span of `2 × DEFAULT_MAX_AGE_SECONDS`.
 * The replay row MUST outlive that full window — otherwise it could be pruned
 * while the proof is still valid, reopening a replay hole — so the TTL is
 * anchored to it rather than a bare 5 minutes.
 */
const JTI_TTL_SECONDS = 2 * DEFAULT_MAX_AGE_SECONDS;

const SERIALIZE_PREFIXES: Record<string, string> = {
  ldp: LDP,
  acl: "http://www.w3.org/ns/auth/acl#",
  foaf: "http://xmlns.com/foaf/0.1/",
  solid: "http://www.w3.org/ns/solid/terms#",
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
};

const ACL_AGENT = "http://www.w3.org/ns/auth/acl#agent";

const DEFAULT_GRAPH: StoredTerm = { termType: "DefaultGraph", value: "" };

/** Config the front door forwards to the DO (everything else is per-request). */
interface ForwardedConfig {
  readonly maxInlineBytes?: number;
  /** Owner WebIDs, always granted full access (bootstraps ACL management). */
  readonly owners?: readonly string[];
  /** Permit unauthenticated (proof-less) writes where WAC grants the public. */
  readonly allowAnonymousWrites?: boolean;
  /**
   * The storage root container's path (the pathname of the pod `baseUrl`,
   * normalized to a trailing slash; `"/"` for an origin-root pod). This single
   * container MUST NOT be deletable, so `DELETE` against it is refused and the
   * advertised `Allow` omits it.
   */
  readonly storageRoot?: string;
  /** The origin of the pod `baseUrl`. A door can be on another host. */
  readonly origin?: string;
  /** The URL path of a WebDAV door that shows the files of the storage root. */
  readonly webdavMountPath?: string;
}

/** A change to announce to notification subscribers. */
type ChangeType = "Create" | "Update" | "Delete";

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

/** A named-node triple in the default graph. */
function iriQuad(
  subject: string,
  predicate: string,
  object: string,
): StoredQuad {
  return {
    subject: { termType: "NamedNode", value: subject },
    predicate: { termType: "NamedNode", value: predicate },
    object: { termType: "NamedNode", value: object },
    graph: DEFAULT_GRAPH,
  };
}

/** Whether a stored quad is `<subject> ldp:contains <object>`. */
function isContainsQuad(quad: StoredQuad, subject: string): boolean {
  return (
    quad.subject.value === subject && quad.predicate.value === `${LDP}contains`
  );
}

/** How long to wait before orphans that `GC_DB` did not take are sent again. */
const ORPHAN_RETRY_MS = 5 * 60_000;

export class SolidPodObject extends DurableObject<SolidPodEnv> {
  #store: Store | null = null;
  readonly #sql: SqlStorage;
  /** Owner WebIDs (deployment-constant), set from the forwarded config. */
  #owners: readonly string[] = [];
  /** Whether proof-less (anonymous) writes are permitted; see {@link JTI_TTL_SECONDS}. */
  #allowAnonymousWrites = false;
  /** The storage root container's path; this container is undeletable. */
  #storageRoot = "/";
  /** Class 2 WebDAV lock store, lazily built over this DO's SQLite (spec §2). */
  #locks: LockStore | null = null;
  /** WebDAV app-password store, lazily built over this DO's SQLite (spec §1). */
  #credentials: CredentialStore | null = null;
  /** WebDAV dead-property store, lazily built over this DO's SQLite (spec §4). */
  #deadProps: PropertyStore | null = null;
  /** The WebDAV Class 2 verb router of each mount, over the in-DO backend. */
  readonly #webdavHandlers = new Map<string | undefined, WebdavHandler>();

  constructor(state: DurableObjectState, env: SolidPodEnv) {
    super(state, env);
    this.#sql = state.storage.sql;
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS dpop_jti (
         jti        TEXT PRIMARY KEY,
         expires_at INTEGER NOT NULL
       )`,
    );
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS webdav_aux_twins (
         path TEXT PRIMARY KEY,
         twin TEXT NOT NULL,
         etag TEXT NOT NULL
       )`,
    );
  }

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

  /** The `Allow` method list for `path`, dropping DELETE on the storage root. */
  #allow(path: string): string {
    return allowFor(path, this.#storageRoot);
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

    this.#owners = config.owners ?? [];
    this.#allowAnonymousWrites = config.allowAnonymousWrites ?? false;
    this.#storageRoot = config.storageRoot ?? "/";
    const store = this.#getStore(config);
    const url = new URL(request.url);
    const origin = url.origin;
    const podOrigin = config.origin ?? origin;
    this.#ensureStorageRoot(store, podOrigin);
    // Keep the path percent-encoded: decoding `%2F` would conflate it with a
    // real path separator and corrupt store keys / resource IRIs.
    const path = url.pathname;
    const webidHeader = request.headers.get(INTERNAL_HEADERS.webid);
    const agent =
      webidHeader && webidHeader.length > 0 ? webidHeader : undefined;

    // The upgrade branch sits *after* the config/agent extraction so the
    // subscription carries the connecting agent's WebID (and so the forwarded
    // owners/storage-root are set on the object) — `#broadcast` WAC-filters
    // per subscriber and cannot do that without them.
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return this.#handleWebSocketUpgrade(agent);
    }

    const jti = request.headers.get(INTERNAL_HEADERS.jti) ?? undefined;
    const requestOrigin = request.headers.get("origin") ?? undefined;

    const method = request.method.toUpperCase();

    // The owner-gated WebDAV app-password management endpoint (mint/list/revoke).
    if (request.headers.get(INTERNAL_HEADERS.webdavAdmin) === "1") {
      return this.#webdavCredentialsAdmin(request, agent);
    }

    // The WebDAV "second door": when the front door marks a request, route it
    // through the Class 2 verb router over this same pod's store + lock /
    // app-password SQLite, instead of the Solid LDP path (spec `@dwk/webdav`).
    if (request.headers.get(INTERNAL_HEADERS.webdav) === "1") {
      const { webdavMountPath: mountPath } = config;
      return this.#webdav(
        request,
        store,
        mountPath === undefined ? origin : podOrigin,
        mountPath,
      );
    }

    if (method === "OPTIONS") return this.#options(path);

    try {
      switch (method) {
        case "HEAD":
        case "GET":
          return await this.#authorizeThenAsync(
            store,
            origin,
            path,
            "read",
            agent,
            requestOrigin,
            () =>
              this.#read(
                store,
                origin,
                path,
                request,
                method === "HEAD",
                agent,
                requestOrigin,
              ),
          );
        case "PUT":
          return await this.#authorizeThenAsync(
            store,
            origin,
            path,
            "write",
            agent,
            requestOrigin,
            () => this.#put(store, origin, path, request, jti),
          );
        case "POST":
          return await this.#authorizeThenAsync(
            store,
            origin,
            path,
            "append",
            agent,
            requestOrigin,
            () => this.#post(store, origin, path, request, jti),
          );
        case "PATCH":
          return await this.#patch(
            store,
            origin,
            path,
            request,
            agent,
            jti,
            requestOrigin,
          );
        case "DELETE":
          // The storage root container is undeletable, ahead of any auth check.
          if (path === this.#storageRoot) {
            return text(405, "The storage root container cannot be deleted", {
              allow: this.#allow(path),
            });
          }
          return await this.#authorizeThenAsync(
            store,
            origin,
            path,
            "write",
            agent,
            requestOrigin,
            () => this.#delete(store, origin, path, request, jti),
          );
        default:
          return text(405, "Method Not Allowed", { allow: this.#allow(path) });
      }
    } catch (error) {
      if (error instanceof PreconditionFailedError) {
        return text(412, "Precondition Failed");
      }
      if (error instanceof LengthRequiredError) {
        return text(411, "Length Required");
      }
      if (error instanceof UnsupportedIfError) {
        return text(400, "Unsupported If header");
      }
      if (error instanceof WebdavLockedError) {
        return text(423, "Locked by a WebDAV client");
      }
      if (error instanceof MalformedBodyError) {
        return text(400, "The body is not valid RDF of its Content-Type");
      }
      if (error instanceof ContainerSizeError) {
        return text(413, "The description of a container is too large");
      }
      if (error instanceof ContainerBodyError) {
        return text(415, "The description of a container must be RDF");
      }
      // A `jti` collision surfaces from inside the write transaction (the row
      // and the write commit or roll back together — see `#consumeJti`).
      if (error instanceof DpopReplayError) {
        return this.#replayed();
      }
      throw error;
    }
  }

  // -- authorization wrappers ------------------------------------------------

  /** Map an access path/mode through WAC, deferring `.acl` resources to Control. */
  #decide(
    store: Store,
    origin: string,
    path: string,
    mode: AccessMode,
    agent: string | undefined,
    requestOrigin: string | undefined,
  ): { granted: boolean; status: 401 | 403 } | null {
    // The pod owner always has full access; this bootstraps `.acl` management.
    if (agent !== undefined && this.#owners.includes(agent)) return null;

    const wacPath = isAclPath(path) ? resourceForAcl(path) : path;
    const wacMode: AccessMode = isAclPath(path) ? "control" : mode;
    const decision = authorize(store, origin, wacPath, {
      mode: wacMode,
      ...(agent ? { agent } : {}),
      ...(requestOrigin ? { origin: requestOrigin } : {}),
    });
    if (decision.granted) return null;
    // Unauthenticated denials prompt authentication (401); authenticated
    // denials are a hard 403.
    return { granted: false, status: agent ? 403 : 401 };
  }

  async #authorizeThenAsync(
    store: Store,
    origin: string,
    path: string,
    mode: AccessMode,
    agent: string | undefined,
    requestOrigin: string | undefined,
    run: () => Promise<Response>,
  ): Promise<Response> {
    const denied = this.#decide(
      store,
      origin,
      path,
      mode,
      agent,
      requestOrigin,
    );
    if (denied) return this.#denied(denied.status);
    return run();
  }

  #denied(status: 401 | 403): Response {
    return text(status, status === 401 ? "Unauthorized" : "Forbidden", {
      ...(status === 401 ? { "www-authenticate": 'DPoP realm="solid"' } : {}),
      // Signal the WAC denial to the front door, which logs it via the injected
      // observability seams and strips this header before replying to the client.
      [INTERNAL_HEADERS.outcome]: PodOutcome.WacDenied,
    });
  }

  /**
   * Forward any blob keys the store outboxed (copy-on-write displacements and
   * deletes) into the shared D1 GC tracking table, so the out-of-band cron can
   * reclaim them without ever waking this Durable Object. No-op when `GC_DB` is
   * not bound.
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
          event: SolidPodLogEvent.OrphansNotForwarded,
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

  // -- DPoP replay -----------------------------------------------------------

  /**
   * Refuse a proof-less write unless the deployment opted into anonymous writes.
   * A tokenless request reaches a write handler only when WAC granted the public
   * agent class; without a DPoP proof there is no `jti`, hence no replay /
   * anti-abuse control, so "DPoP everywhere" requires we reject by default.
   * Returns a `401` challenge to block the write, or `null` to let it proceed.
   */
  #denyAnonymousWrite(jti: string | undefined): Response | null {
    if (jti !== undefined || this.#allowAnonymousWrites) return null;
    return text(401, "DPoP proof required for writes", {
      "www-authenticate": 'DPoP realm="solid", error="invalid_token"',
      [INTERNAL_HEADERS.outcome]: PodOutcome.AnonymousWriteRefused,
    });
  }

  /**
   * Check the locks for a Solid write to `path`, and build its in-transaction
   * guard. The check runs now, before the body is read, and in the guard again: a
   * WebDAV client can take a lock while the body arrives.
   *
   * The guard also enforces strict single-use of the write's DPoP `jti`. The
   * store runs it inside the write `transactionSync`, *after* the `If-Match` /
   * `solid:where` preconditions pass, so a `jti` is consumed only when the write
   * actually commits: a failed precondition (412/409) or a lock (423) rolls the
   * row back and leaves the proof reusable for a legitimate retry, and a replayed
   * `jti` aborts the write atomically. No-op for an anonymous write (it carries no
   * proof; admission is gated by {@link #denyAnonymousWrite}).
   */
  #writeGuard(
    store: Store,
    origin: string,
    path: string,
    request: Request,
    jti: string | undefined,
  ): () => void {
    const check = () => this.#checkLocks(store, origin, path, request);
    check();
    return () => {
      check();
      this.#consumeJti(jti);
    };
  }

  /**
   * Evaluate the `If:` header as the WebDAV door does (RFC 4918 §10.4): it is a
   * precondition, and it submits the lock tokens that it names. Then refuse the
   * write when a lock governs `path` and its token is not there, or a lock on a
   * collection that the write adds a member to or removes one from (§7.4). An
   * `.acl` is not a file of the mount: a lock must never keep an owner from
   * changing who has access.
   */
  #checkLocks(
    store: Store,
    origin: string,
    path: string,
    request: Request,
  ): void {
    const header = parseIfHeader(request.headers.get("if"));
    if (header.kind === "unsupported") throw new UnsupportedIfError();
    const locks = this.#webdavLocks();
    if (header.kind === "lists") {
      const isTrue = header.lists.some(({ resourceTag, conditions }) => {
        // Without a tag, a list is about the request URL.
        const url = URL.parse(resourceTag ?? "", request.url);
        const target = url?.origin === origin ? url.pathname : null;
        return conditions.every(({ not, lockToken, etag }) => {
          const holds =
            target !== null &&
            (lockToken !== undefined
              ? locks.locksOn(target).some(({ token }) => token === lockToken)
              : store.head(target)?.etag === etag);
          return holds !== not;
        });
      });
      if (!isTrue) throw new PreconditionFailedError(path);
    }
    if (isAclPath(path)) return;
    const tokens = submittedLockTokens(header);
    const written = [path, ...this.#changedCollections(store, path, request)];
    if (written.some((target) => locks.governingLock(target, tokens))) {
      throw new WebdavLockedError();
    }
  }

  /**
   * The containers that get or lose a member when `request` writes `path`: the
   * parent of a resource that is new or goes away, and those of the missing
   * containers that `#ensureContainerChain` makes. An auxiliary is no member.
   */
  #changedCollections(store: Store, path: string, request: Request): string[] {
    const isAuxiliary = hasReservedAuxiliarySuffix(path);
    if (request.method === "DELETE") {
      return isAuxiliary ? [] : ancestorContainers(path).slice(0, 1);
    }
    const chain = [path, ...ancestorContainers(path)];
    const present = chain.findIndex((key) => store.head(key) !== null);
    // Each missing one is a new member of the next.
    const changed = present < 0 ? chain.slice(1) : chain.slice(1, present + 1);
    return isAuxiliary ? changed.slice(1) : changed;
  }

  /** Prune expired rows, reject a duplicate `jti`, then record this one. */
  #consumeJti(jti: string | undefined): void {
    if (!jti) return;
    const nowSec = Math.floor(Date.now() / 1000);
    this.#sql.exec("DELETE FROM dpop_jti WHERE expires_at < ?", nowSec);
    const existing = this.#sql
      .exec<{
        n: number;
      }>("SELECT COUNT(*) AS n FROM dpop_jti WHERE jti = ?", jti)
      .one().n;
    if (existing > 0) throw new DpopReplayError();
    this.#sql.exec(
      "INSERT INTO dpop_jti (jti, expires_at) VALUES (?, ?)",
      jti,
      nowSec + JTI_TTL_SECONDS,
    );
  }

  // -- read ------------------------------------------------------------------

  async #read(
    store: Store,
    origin: string,
    path: string,
    request: Request,
    headOnly: boolean,
    agent: string | undefined,
    requestOrigin: string | undefined,
  ): Promise<Response> {
    const meta = store.head(path);
    if (!meta) return text(404, "Not Found");

    const ifNoneMatch = request.headers.get("if-none-match");
    if (ifNoneMatch && ifNoneMatchSatisfied(ifNoneMatch, meta.etag)) {
      return new Response(null, { status: 304, headers: { etag: meta.etag } });
    }

    // WAC §5.3.5: GET/HEAD MUST advertise the client's privileges (and the
    // public's) via `WAC-Allow`. Computed once and threaded into the header
    // builder for both the blob and RDF responses.
    const wacAllow = this.#wacAllow(store, origin, path, agent, requestOrigin);

    if (meta.kind === "blob") {
      // Streamed straight from R2 — never buffered in the DO.
      return this.#readBlobResponse(
        store,
        path,
        meta.etag,
        meta.contentType,
        headOnly,
        wacAllow,
      );
    }

    const negotiated = negotiateMediaType(request.headers.get("accept"));
    if (negotiated === null) {
      return text(406, "Not Acceptable");
    }

    const stored = store.readQuads(path);
    const quads = stored.map(storedToQuad);
    // LDN discovery: surface any `ldp:inbox` this resource declares as a
    // `Link rel="…ldp#inbox"` so notification senders can find the inbox without
    // parsing the body. RDF-only — the body must point at its own inbox.
    const inboxIris = discoverInboxIris(stored, toIri(origin, path));
    return this.#serializeResponse(
      quads,
      negotiated,
      origin,
      path,
      meta.etag,
      headOnly,
      inboxIris,
      wacAllow,
    );
  }

  /**
   * Compute the `WAC-Allow` header value for a read (WAC §5.3.5). The format is
   * `user="…",public="…"`: the privileges the authenticated agent holds and the
   * privileges any unauthenticated agent holds, each a space-separated list of
   * lowercase mode tokens. The pod owner always holds the full set.
   */
  #wacAllow(
    store: Store,
    origin: string,
    path: string,
    agent: string | undefined,
    requestOrigin: string | undefined,
  ): string {
    // The owner always holds the full set, so we never need to evaluate their
    // modes — only the public's. Otherwise resolve the effective ACL once and
    // evaluate the authenticated agent and the public against it together.
    const empty = (): Set<AccessMode> => new Set<AccessMode>();
    if (agent !== undefined && this.#owners.includes(agent)) {
      const [publicModes = empty()] = grantedModes(
        store,
        origin,
        path,
        [undefined],
        requestOrigin,
      );
      const full = new Set<AccessMode>(["read", "write", "append", "control"]);
      return wacAllowHeader(full, publicModes);
    }
    const [userModes = empty(), publicModes = empty()] = grantedModes(
      store,
      origin,
      path,
      [agent, undefined],
      requestOrigin,
    );
    return wacAllowHeader(userModes, publicModes);
  }

  async #readBlobResponse(
    store: Store,
    path: string,
    etag: string,
    contentType: string,
    headOnly: boolean,
    wacAllow: string,
  ): Promise<Response> {
    const blob = await store.readBlob(path);
    if (!blob) return text(404, "Not Found");
    const headers = baseHeaders(
      path,
      etag,
      blob.contentType || contentType,
      this.#allow(path),
    );
    headers.set("content-length", String(blob.size));
    headers.set("wac-allow", wacAllow);
    // User-supplied bytes served back with a user-supplied content type are a
    // stored-XSS vector on public/shared-origin deployments; nosniff stops the
    // browser from re-interpreting a mislabeled blob as HTML/script.
    headers.set("x-content-type-options", "nosniff");
    // A real HTML or SVG file still opens as one, but in an origin of its own
    // and with no scripts. Apps read it with `fetch`, which this does not touch.
    headers.set("content-security-policy", "sandbox");
    if (headOnly) {
      await blob.stream.cancel();
      return new Response(null, { status: 200, headers });
    }
    return new Response(blob.stream, { status: 200, headers });
  }

  async #serializeResponse(
    quads: Quad[],
    negotiated: Negotiated,
    origin: string,
    path: string,
    etag: string,
    headOnly: boolean,
    inboxIris: readonly string[],
    wacAllow: string,
  ): Promise<Response> {
    const body = await serializeRdf(quads, negotiated.mediaType, {
      baseIRI: toIri(origin, path),
      prefixes: SERIALIZE_PREFIXES,
    });
    const headers = baseHeaders(
      path,
      etag,
      negotiated.mediaType,
      this.#allow(path),
      inboxIris,
    );
    headers.set("wac-allow", wacAllow);
    return new Response(headOnly ? null : body, { status: 200, headers });
  }

  // -- put -------------------------------------------------------------------

  async #put(
    store: Store,
    origin: string,
    path: string,
    request: Request,
    jti: string | undefined,
  ): Promise<Response> {
    const blocked = this.#denyAnonymousWrite(jti);
    if (blocked) return blocked;

    const guard = this.#writeGuard(store, origin, path, request, jti);
    const existed = store.head(path) !== null;
    // Both preconditions are threaded into the store write and re-checked
    // inside its transaction, so there is no TOCTOU window here. `existed` is
    // only used to pick the 201/204 status; it is not relied on for safety.
    // The `jti` replay row is consumed in that same transaction (`guard`), so a
    // rejected precondition does not burn the proof.
    await this.#writeBody(store, origin, path, request, {
      ifMatch: ifMatchOf(request),
      ifNoneMatch: ifNoneMatchOf(request),
      guard,
    });
    this.#ensureContainerChain(store, origin, path);
    await this.#drainOrphans(store);

    this.#broadcast(
      store,
      origin,
      path,
      toIri(origin, path),
      existed ? "Update" : "Create",
    );
    const meta = store.head(path);
    return new Response(null, {
      status: existed ? 204 : 201,
      headers: meta
        ? {
            etag: meta.etag,
            location: toIri(origin, path),
            allow: this.#allow(path),
          }
        : { location: toIri(origin, path), allow: this.#allow(path) },
    });
  }

  // -- post ------------------------------------------------------------------

  async #post(
    store: Store,
    origin: string,
    path: string,
    request: Request,
    jti: string | undefined,
  ): Promise<Response> {
    if (!isContainer(path)) {
      return text(405, "POST target must be a container", {
        allow: this.#allow(path),
      });
    }
    const blocked = this.#denyAnonymousWrite(jti);
    if (blocked) return blocked;

    const asContainer = linkIndicatesContainer(request.headers.get("link"));
    const slug = request.headers.get("slug");
    // Honor an explicit Slug once; on collision fall back to random names.
    let key = childKey(path, slug, asContainer);
    while (store.head(key) !== null) {
      key = childKey(path, null, asContainer);
    }

    // The key is free now, but another request can take it while this body comes
    // in. The condition is checked, and the `jti` consumed, in the transaction.
    const guard = this.#writeGuard(store, origin, key, request, jti);
    try {
      await this.#writeBody(store, origin, key, request, {
        ifNoneMatch: "*",
        guard,
      });
    } catch (error) {
      const isTaken =
        error instanceof PreconditionFailedError && store.head(key) !== null;
      if (!isTaken) throw error;
      return text(409, "Another request took this name. Send it again.");
    }
    this.#ensureContainerChain(store, origin, key);
    await this.#drainOrphans(store);

    const childIri = toIri(origin, key);
    // Each notification is filtered against the resource it announces: the new
    // child (`key`) for the creation, the parent container (`path`) for its
    // containment update.
    this.#broadcast(store, origin, key, childIri, "Create");
    this.#broadcast(store, origin, path, toIri(origin, path), "Update");
    const meta = store.head(key);
    return new Response(null, {
      status: 201,
      headers: meta
        ? { location: childIri, etag: meta.etag, allow: this.#allow(key) }
        : { location: childIri, allow: this.#allow(key) },
    });
  }

  // -- patch -----------------------------------------------------------------

  async #patch(
    store: Store,
    origin: string,
    path: string,
    request: Request,
    agent: string | undefined,
    jti: string | undefined,
    requestOrigin: string | undefined,
  ): Promise<Response> {
    // Every patch requires at least Append access — Write is satisfied by
    // either an Append or Write grant (`@dwk/wac`), so an agent denied here
    // cannot hold Write either. Gate on this *before* buffering or parsing
    // the body so an unauthorized caller can't force the single-threaded DO
    // to do that work at all.
    const appendDenied = this.#decide(
      store,
      origin,
      path,
      "append",
      agent,
      requestOrigin,
    );
    if (appendDenied) return this.#denied(appendDenied.status);

    const blocked = this.#denyAnonymousWrite(jti);
    if (blocked) return blocked;
    const guard = this.#writeGuard(store, origin, path, request, jti);

    const contentType = request.headers.get("content-type") ?? "";
    const peeked = await readUpToLimit(request.body, store.maxInlineBytes);
    if (peeked.kind === "overflow") {
      return text(413, "Patch document too large");
    }
    const body = new TextDecoder().decode(peeked.bytes);

    let parsed;
    try {
      parsed = parsePatch(body, contentType, toIri(origin, path));
    } catch (error) {
      // A document-constraint violation (malformed N3, missing type triple,
      // duplicate predicate, blank node or unbound variable in a template) means
      // the patch does not satisfy the N3 Patch document constraints → 422
      // (Solid Protocol §5.3.1, `#server-patch-n3-invalid`).
      if (error instanceof PatchConstraintError) {
        return text(422, `Invalid patch document: ${error.code}`);
      }
      if (error instanceof PatchProblem) {
        return error.code === "unsupported_media_type"
          ? text(415, "Unsupported patch media type")
          : text(400, `Malformed patch: ${error.code}`);
      }
      throw error;
    }

    // Append authorizes insert-only patches; any delete requires Write. The
    // Append-level gate above already covers the append case, so only a
    // delete-bearing patch needs the stronger re-check here.
    if (parsed.deletes.length > 0) {
      const writeDenied = this.#decide(
        store,
        origin,
        path,
        "write",
        agent,
        requestOrigin,
      );
      if (writeDenied) return this.#denied(writeDenied.status);
    }

    // From here to the write there is no `await`, so the resource stays as it is.
    const held = store.head(path);
    if (held?.kind === "blob") {
      return text(409, "Only an RDF document can be patched");
    }
    const existed = held !== null;
    const current = store.readQuads(path);
    let resolved;
    try {
      resolved = resolvePatch(parsed, current);
    } catch (error) {
      // An unbound template variable surfaced here (the SPARQL path, which has
      // no static check) is a document constraint violation → 422.
      if (error instanceof PatchConstraintError) {
        return text(422, `Invalid patch document: ${error.code}`);
      }
      if (error instanceof PatchProblem) {
        // `where_too_complex` is our own DoS guard, not a Solid-defined
        // condition (a richer-than-supported `where` pattern); we keep it a
        // 400 Bad Request as a non-spec extension. The remaining outcomes —
        // `no_match`, `ambiguous_match`, `delete_not_found` — are binding/state
        // results that mean the patch's precondition does not hold against the
        // current document: 409 Conflict (`#server-patch-n3-semantics`).
        return error.code === "where_too_complex"
          ? text(400, `Patch where pattern too complex: ${error.code}`)
          : text(409, `Patch does not apply: ${error.code}`);
      }
      throw error;
    }

    // The server alone manages what a container contains.
    const containerIri = toIri(origin, path);
    if (
      isContainer(path) &&
      [...resolved.deletes, ...resolved.inserts].some((quad) =>
        isContainsQuad(quad, containerIri),
      )
    ) {
      return text(409, "The server manages the members of a container");
    }

    try {
      store.patchQuads(
        path,
        { deletes: resolved.deletes, inserts: resolved.inserts },
        {
          ifMatch: ifMatchOf(request),
          contentType: "text/turtle",
          guard,
        },
      );
    } catch (error) {
      if (error instanceof PreconditionFailedError)
        return text(412, "Precondition Failed");
      throw error;
    }
    this.#ensureContainerChain(store, origin, path);
    await this.#drainOrphans(store);

    this.#broadcast(
      store,
      origin,
      path,
      toIri(origin, path),
      existed ? "Update" : "Create",
    );
    const meta = store.head(path);
    return new Response(null, {
      status: existed ? 204 : 201,
      headers: meta
        ? { etag: meta.etag, allow: this.#allow(path) }
        : { allow: this.#allow(path) },
    });
  }

  // -- delete ----------------------------------------------------------------

  async #delete(
    store: Store,
    origin: string,
    path: string,
    request: Request,
    jti: string | undefined,
  ): Promise<Response> {
    const blocked = this.#denyAnonymousWrite(jti);
    if (blocked) return blocked;

    const meta = store.head(path);
    if (!meta) return text(404, "Not Found");
    const guard = this.#writeGuard(store, origin, path, request, jti);
    const readers = this.#readers(store, origin, path);

    try {
      store.delete(path, {
        ifMatch: ifMatchOf(request),
        // Re-check container emptiness inside the delete transaction so a
        // concurrent child write cannot slip in between the check and the
        // delete (LDP: a non-empty container MUST NOT be deleted), then consume
        // the `jti` in that same transaction. The emptiness check runs first so
        // a 409 leaves the proof reusable; the `jti` is burned only if the
        // delete commits.
        guard: () => {
          if (
            isContainer(path) &&
            store
              .readQuads(path)
              .some((q) => isContainsQuad(q, toIri(origin, path)))
          ) {
            throw new ContainerNotEmptyError();
          }
          guard();
        },
      });
    } catch (error) {
      if (error instanceof ContainerNotEmptyError) {
        return text(409, "Container is not empty");
      }
      throw error;
    }
    this.#deleteAuxiliaries(store, path);
    // A Solid-door DELETE drops the resource's WebDAV dead properties too —
    // a later same-name resource must not inherit them (spec §3: same pod,
    // two protocols), and neither must it find the lock.
    this.#webdavProperties().removeTree(path);
    this.#webdavLocks().removeTree(path);
    this.#removeContainment(store, origin, path);
    await this.#drainOrphans(store);
    this.#notify(readers, toIri(origin, path), "Delete");
    return new Response(null, {
      status: 204,
      headers: { allow: this.#allow(path) },
    });
  }

  // -- options ---------------------------------------------------------------

  #options(path: string): Response {
    return new Response(null, {
      status: 204,
      headers: {
        allow: this.#allow(path),
        "accept-patch": "text/n3, application/sparql-update",
        ...(isContainer(path) ? { "accept-post": ACCEPT_POST } : {}),
      },
    });
  }

  // -- webdav (the "second door") --------------------------------------------

  /** The Class 2 lock store over this pod's SQLite (built once). */
  #webdavLocks(): LockStore {
    return (this.#locks ??= new LockStore(
      this.#sql,
      resolveLockPolicy(),
      this.#storageRoot,
    ));
  }

  /** The dead-property store over this pod's SQLite (built once). */
  #webdavProperties(): PropertyStore {
    return (this.#deadProps ??= new PropertyStore(this.#sql));
  }

  /** The app-password store over this pod's SQLite (built once). */
  #webdavCredentials(): CredentialStore {
    return (this.#credentials ??= new CredentialStore(
      this.#sql,
      {},
      undefined,
      this.env.WEBDAV_PEPPER,
    ));
  }

  /**
   * The owner-gated app-password endpoint (spec §1). The Solid front door has
   * already verified a DPoP-bound token; here we re-check ownership, then
   * mint (`POST`), list (`GET`), or revoke (`DELETE ?id=…`). Credentials bind to
   * the authenticated owner's WebID, and an owner only ever sees / revokes their
   * own. The minted plaintext secret is returned exactly once.
   */
  async #webdavCredentialsAdmin(
    request: Request,
    agent: string | undefined,
  ): Promise<Response> {
    if (agent === undefined) return text(401, "Unauthorized");
    if (!this.#owners.includes(agent)) return text(403, "Forbidden");

    const credentials = this.#webdavCredentials();
    switch (request.method.toUpperCase()) {
      case "GET":
        return jsonResponse(
          200,
          credentials.list(agent).map((record) => ({
            credentialId: record.credentialId,
            label: record.label,
            scope: record.scope,
            createdAt: record.createdAt,
            expiresAt: record.expiresAt,
          })),
        );

      case "POST": {
        let parsed: unknown;
        try {
          parsed = JSON.parse(await request.text());
        } catch {
          return text(400, "Invalid JSON body");
        }
        const body =
          parsed && typeof parsed === "object"
            ? (parsed as Record<string, unknown>)
            : {};
        const label =
          typeof body.label === "string" && body.label.trim().length > 0
            ? body.label.trim()
            : null;
        const scopeInput =
          body.scope && typeof body.scope === "object"
            ? (body.scope as Record<string, unknown>)
            : {};
        const modes = Array.isArray(scopeInput.modes)
          ? scopeInput.modes.filter(
              (m): m is "read" | "write" => m === "read" || m === "write",
            )
          : [];
        if (label === null || modes.length === 0) {
          return text(400, "label and a non-empty scope.modes are required");
        }
        // A path-prefix scope is matched against absolute WebDAV paths, so
        // normalize it to a leading slash.
        const pathPrefix =
          typeof scopeInput.pathPrefix === "string"
            ? scopeInput.pathPrefix.startsWith("/")
              ? scopeInput.pathPrefix
              : `/${scopeInput.pathPrefix}`
            : null;
        const scope = {
          modes,
          ...(pathPrefix !== null ? { pathPrefix } : {}),
        };
        // A positive safe integer epoch; reject NaN/Infinity/non-positive.
        const expiresAt =
          typeof body.expiresAt === "number" &&
          Number.isSafeInteger(body.expiresAt) &&
          body.expiresAt > 0
            ? body.expiresAt
            : null;
        const minted = await credentials.mint({
          webid: agent,
          label,
          scope,
          ...(expiresAt !== null ? { expiresAt } : {}),
        });
        // The plaintext secret and username are shown exactly once.
        return jsonResponse(201, {
          username: minted.username,
          secret: minted.secret,
          credentialId: minted.record.credentialId,
          label: minted.record.label,
          scope: minted.record.scope,
          createdAt: minted.record.createdAt,
          expiresAt: minted.record.expiresAt,
        });
      }

      case "DELETE": {
        const id = new URL(request.url).searchParams.get("id");
        if (!id) return text(400, "Missing credential id (?id=…)");
        const record = credentials.get(id);
        // An owner may only revoke a credential bound to their own WebID.
        if (!record || record.webid !== agent) return text(404, "Not Found");
        credentials.revoke(id);
        return new Response(null, { status: 204 });
      }

      default:
        return text(405, "Method Not Allowed", {
          allow: "GET, POST, DELETE",
        });
    }
  }

  /**
   * Route a WebDAV request through the Class 2 verb router (`@dwk/webdav`) over
   * this pod's store, WAC, and lock / app-password SQLite. The router maps the
   * URLs of the mount; the backend sees only the paths and IRIs of the pod.
   */
  async #webdav(
    request: Request,
    store: Store,
    origin: string,
    mountPath: string | undefined,
  ): Promise<Response> {
    let handler = this.#webdavHandlers.get(mountPath);
    if (!handler) {
      handler = createWebdav({
        baseUrl: toIri(origin, this.#storageRoot),
        ...(mountPath !== undefined ? { mountPath } : {}),
        backend: () => this.#webdavBackend(store, origin),
      });
      this.#webdavHandlers.set(mountPath, handler);
    }
    // The router never touches `ctx`; the DO has no `ExecutionContext`, so a cast
    // satisfies the shared handler signature without inventing a fake one.
    return handler(request, this.env, this.ctx as unknown as ExecutionContext);
  }

  /** The in-DO storage seam the WebDAV router translates verbs onto. */
  #webdavBackend(store: Store, origin: string): WebdavBackend {
    // Arrow-function properties below capture this DO as their lexical `this`,
    // so the seam reaches the pod's private write/containment helpers directly.
    // A `ldp:contains` object is expected to always be same-origin (the store
    // itself only ever writes same-origin containment quads), but #337 found
    // that a client can PUT a forged cross-origin `ldp:contains` triple into a
    // container body; this is the defensive guard so slicing an unexpected
    // off-origin IRI can't produce a bogus, non-`/`-rooted "path" that then
    // gets handed to the store as if it were one of this pod's own resources.
    // A plain `startsWith(origin)` is not that guard: `origin` +
    // `.attacker.com/x` also starts with `origin`'s characters (host-suffix
    // spoofing), so the match requires either exact equality or a `/`
    // immediately after `origin` — a real path boundary, not just a shared
    // string prefix.
    const toPath = (iri: string): string | null =>
      iri === origin || iri.startsWith(`${origin}/`)
        ? iri.slice(origin.length)
        : null;

    const statOf = (path: string): ResourceStat | null => {
      const meta = store.head(path);
      if (!meta) return null;
      const collection = isContainer(path);
      return {
        path,
        collection,
        etag: meta.etag,
        contentType: collection ? "text/turtle" : meta.contentType,
        // The store tracks a per-resource byte size and mtime, so no extra R2
        // read is needed for a blob's size. Size is `0` for collections (the
        // router omits `getcontentlength` for them) and approximate for RDF (the
        // stored upload bytes; a GET re-serializes and sets its own length).
        contentLength: collection ? 0 : meta.size,
        lastModified: meta.modifiedAt,
      };
    };

    return {
      stat: async (path: string) => statOf(path),

      listChildren: async (path: string): Promise<readonly ResourceStat[]> => {
        const containerIri = toIri(origin, path);
        const children = store
          .readQuads(path)
          .filter((q) => isContainsQuad(q, containerIri))
          .map((q) => q.object.value);
        // Stat children concurrently: a blob's stat costs an R2 round-trip, so a
        // `statOf` is a synchronous SQLite lookup now (no per-child R2 read), so
        // a plain map suffices.
        return children
          .map((iri) => {
            const child = toPath(iri);
            return child === null || parentContainer(child) !== path
              ? null
              : statOf(child);
          })
          .filter((child): child is ResourceStat => child !== null);
      },

      read: async (path: string): Promise<ResourceBody | null> => {
        const meta = store.head(path);
        if (!meta || isContainer(path)) return null;
        if (meta.kind === "blob") {
          // One R2 read: build the stat from the blob's own metadata rather than
          // calling `statOf` (which would itself read + cancel the blob — two
          // R2 gets per WebDAV GET).
          const blob = await store.readBlob(path);
          if (!blob) return null;
          const stat: ResourceStat = {
            path,
            collection: false,
            etag: meta.etag,
            contentType: blob.contentType || meta.contentType,
            // `readBlob` already has the object, so use its R2 size — correct
            // even for a blob written before the store tracked `size`.
            contentLength: blob.size,
            lastModified: meta.modifiedAt,
          };
          return { stat, body: blob.stream };
        }
        const stat = statOf(path);
        if (!stat) return null;
        // An RDF resource is serialized to Turtle on the way out so OS clients
        // see a concrete file, mirroring the Solid GET default serialization.
        const quads = store.readQuads(path).map(storedToQuad);
        const turtle = await serializeRdf(quads, "text/turtle", {
          baseIRI: toIri(origin, path),
          prefixes: SERIALIZE_PREFIXES,
        });
        const bytes = new TextEncoder().encode(turtle);
        return {
          stat: {
            ...stat,
            contentType: "text/turtle",
            contentLength: bytes.byteLength,
          },
          body: new Response(bytes).body as ReadableStream<Uint8Array>,
        };
      },

      write: async (
        path: string,
        body: ReadableStream<Uint8Array> | null,
        contentType: string,
        preconditions: WritePreconditions,
        contentLength: number | null = null,
      ): Promise<WriteOutcome> => {
        const isNew = (): boolean => {
          if (!this.#hasExistingParent(store, path)) {
            throw new WebdavResourceConflict("missing parent collection");
          }
          return store.head(path) === null;
        };
        const existed = !isNew();
        try {
          await this.#writeResolvedBody(
            store,
            origin,
            path,
            body,
            contentType,
            contentLength,
            // Again in the transaction: the parent can go while the body arrives.
            webdavPreconditions(preconditions, isNew),
          );
        } catch (error) {
          throw mapStoreError(error);
        }
        this.#ensureContainerChain(store, origin, path);
        await this.#drainOrphans(store);
        this.#broadcast(
          store,
          origin,
          path,
          toIri(origin, path),
          existed ? "Update" : "Create",
        );
        const meta = store.head(path);
        return { created: !existed, ...(meta ? { etag: meta.etag } : {}) };
      },

      makeCollection: async (path: string): Promise<WriteOutcome> => {
        if (!this.#hasExistingParent(store, path)) {
          throw new WebdavResourceConflict("missing parent collection");
        }
        try {
          store.writeQuads(path, containerTypeQuads(toIri(origin, path)), {
            contentType: "text/turtle",
          });
        } catch (error) {
          throw mapStoreError(error);
        }
        this.#ensureContainerChain(store, origin, path);
        await this.#drainOrphans(store);
        this.#broadcast(store, origin, path, toIri(origin, path), "Create");
        const meta = store.head(path);
        return { created: true, ...(meta ? { etag: meta.etag } : {}) };
      },

      remove: async (
        path: string,
        preconditions: WritePreconditions,
      ): Promise<void> => {
        const readers = this.#readers(store, origin, path);
        try {
          // WebDAV DELETE on a collection acts as if `Depth: infinity`
          // (RFC 4918 §9.6.1): the whole subtree goes with it — unlike the
          // Solid door, which keeps LDP's refuse-on-non-empty semantics.
          // litmus's `begin` relies on this to clear a previous run's
          // leftover `/litmus/` tree. Preconditions apply to the collection
          // itself; its row is deleted first (enforcing them), then the
          // subtree is swept by prefix.
          store.delete(path, {
            ...(preconditions.ifMatch !== undefined
              ? { ifMatch: preconditions.ifMatch }
              : {}),
          });
          if (isContainer(path)) this.#webdavDeleteTree(store, path);
          else this.#deleteAuxiliaries(store, path);
        } catch (error) {
          throw mapStoreError(error);
        }
        // Dead properties die with the resource (a later same-name resource
        // must not resurrect them); the collection case is covered again by
        // #webdavDeleteTree, harmlessly. So do its locks.
        this.#webdavProperties().removeTree(path);
        this.#webdavLocks().removeTree(path);
        this.#removeContainment(store, origin, path);
        await this.#drainOrphans(store);
        this.#notify(readers, toIri(origin, path), "Delete");
      },

      copy: async (
        from: string,
        to: string,
        depth: "0" | "infinity",
      ): Promise<WriteOutcome> => {
        // Defensive: a collection's destination must be a collection path so
        // child keys concatenate correctly. The router normalizes this, but the
        // backend is a public seam, so guard here too.
        const dest = collectionDest(from, to);
        refuseOwnCollection(from, dest);
        // RFC 4918 §9.8.5: COPY onto a destination whose immediate parent
        // doesn't exist must 409, not auto-vivify it (same bug class as
        // MKCOL/PUT — litmus copymove `copy_nodestcoll`).
        if (!this.#hasExistingParent(store, dest)) {
          throw new WebdavResourceConflict("missing destination parent");
        }
        const destExisted = store.head(dest) !== null;
        // Overwrite is delete-then-copy (the router already 412'd a no-overwrite
        // collision), so the destination subtree never lingers under the copy.
        // One transaction: an error leaves the old destination as it was.
        store.transaction(() => {
          if (destExisted) this.#webdavDeleteTree(store, dest, true);
          this.#webdavCopyTree(store, origin, from, dest, depth);
          // Dead properties travel with the copy (RFC 4918 §9.8.2); Depth: 0
          // copies only the named collection's own properties.
          this.#webdavProperties().copyTree(from, dest, depth === "infinity");
          this.#ensureContainerChain(store, origin, dest);
        });
        await this.#drainOrphans(store);
        this.#broadcast(
          store,
          origin,
          dest,
          toIri(origin, dest),
          destExisted ? "Update" : "Create",
        );
        return { created: !destExisted };
      },

      move: async (
        from: string,
        to: string,
        _depth: "0" | "infinity",
      ): Promise<WriteOutcome> => {
        // MOVE is always Depth: infinity (RFC 4918 §9.9.3): copy the whole
        // subtree, then drop the source.
        const dest = collectionDest(from, to);
        refuseOwnCollection(from, dest);
        // Same missing-destination-parent guard as COPY (RFC 4918 §9.9.4).
        if (!this.#hasExistingParent(store, dest)) {
          throw new WebdavResourceConflict("missing destination parent");
        }
        const destExisted = store.head(dest) !== null;
        const readers = this.#readers(store, origin, from);
        // One transaction, as for COPY: the source goes only with the copy done.
        store.transaction(() => {
          if (destExisted) this.#webdavDeleteTree(store, dest, true);
          this.#webdavCopyTree(store, origin, from, dest, "infinity");
          // Dead properties MUST move with the resource (RFC 4918 §9.9.1,
          // litmus `propmove`); the source's rows go with #webdavDeleteTree.
          this.#webdavProperties().copyTree(from, dest, true);
          this.#webdavCarryAuxiliaries(store, origin, from, dest);
          this.#ensureContainerChain(store, origin, dest);
          this.#webdavDeleteTree(store, from);
          this.#webdavLocks().removeTree(from);
          this.#removeContainment(store, origin, from);
        });
        await this.#drainOrphans(store);
        this.#broadcast(
          store,
          origin,
          dest,
          toIri(origin, dest),
          destExisted ? "Update" : "Create",
        );
        this.#notify(readers, toIri(origin, from), "Delete");
        return { created: !destExisted };
      },

      authorize: async (
        webid: string,
        path: string,
        mode: WebdavMode,
      ): Promise<boolean> => {
        // The pod owner always has full access; otherwise the app-password's
        // resolved WebID is evaluated by WAC exactly as a Solid request would
        // be (effective access = app-password scope ∩ WAC).
        if (this.#owners.includes(webid)) return true;
        const decision = authorize(store, origin, path, {
          mode: mode === "write" ? "write" : "read",
          agent: webid,
        });
        return decision.granted;
      },

      locks: this.#webdavLocks(),
      credentials: this.#webdavCredentials(),
      properties: this.#webdavProperties(),
    };
  }

  /**
   * Recursively copy `from`→`to` over the store. A data resource is copied
   * verbatim: RDF quads as they are, and of a blob only the pointer to its
   * content-addressed R2 object, so the copy needs no R2 request. A container is
   * recreated fresh and its `ldp:contains` rebuilt as children copy in, so the
   * server-managed membership reflects the new tree rather than pointing back at
   * the source. `Depth: 0` copies only the collection itself (RFC 4918 §9.8.3).
   */
  #webdavCopyTree(
    store: Store,
    origin: string,
    from: string,
    to: string,
    depth: "0" | "infinity",
  ): void {
    if (!isContainer(from)) {
      store.copy(from, to);
    } else if (store.head(from)) {
      store.writeQuads(to, containerTypeQuads(toIri(origin, to)), {
        contentType: "text/turtle",
      });
      if (depth === "infinity") {
        const children = store
          .readQuads(from)
          .filter((q) => isContainsQuad(q, toIri(origin, from)))
          .map((q) => q.object.value);
        for (const childIri of children) {
          if (!childIri.startsWith(`${origin}/`)) continue;
          const childPath = childIri.slice(origin.length);
          if (parentContainer(childPath) !== from) continue;
          const destChild = to + childPath.slice(from.length);
          this.#webdavCopyTree(store, origin, childPath, destChild, "infinity");
          this.#setContainment(store, origin, to, destChild, true);
        }
      }
    }
  }

  /**
   * Give the target of a `MOVE` the auxiliary resources (`.acl`, `.meta`) of the
   * source and of its members (RFC 3744 §7.3: a `MOVE` keeps the ACL). They are
   * not contained members, so `#webdavCopyTree` does not see them.
   *
   * The auxiliaries of a single file also stay at the old name. An editor saves
   * with two moves, the old file away and the new one to its name, and that name
   * must keep its rules. So the same auxiliary is at two names. When the file
   * moves between these names again, and does not have it any more, the other one
   * goes too: it is what the owner deleted.
   */
  #webdavCarryAuxiliaries(
    store: Store,
    origin: string,
    from: string,
    to: string,
  ): void {
    const single = !isContainer(from);
    const keys = single
      ? auxiliaryPaths(from)
      : store
          .list(from)
          .map(({ key }) => key)
          .filter(hasReservedAuxiliarySuffix);
    for (const key of keys) {
      const target = to + key.slice(from.length);
      const meta = store.head(key);
      if (meta) {
        const etag = this.#carryAuxiliary(store, origin, meta, target);
        if (single) {
          this.#recordTwin(target, key, etag);
          this.#recordTwin(key, target, meta.etag);
        }
      } else if (this.#isUnchangedTwin(store, target, key)) {
        store.delete(target, {});
      }
    }
  }

  /**
   * Write one auxiliary resource to its new name. In its quads, the IRIs of the
   * resource that it is about and of itself follow; each other IRI stays. So does
   * an `acl:agent`: a WebID is an identity, not a place.
   */
  #carryAuxiliary(
    store: Store,
    origin: string,
    meta: ResourceMeta,
    target: string,
  ): string {
    if (meta.kind === "blob") return store.copy(meta.key, target)!;
    const [oldIri, newIri] = [toIri(origin, meta.key), toIri(origin, target)];
    const follow = (term: StoredTerm): StoredTerm => {
      if (term.termType !== "NamedNode") return term;
      if (term.value === resourceForAuxiliary(oldIri)) {
        return { ...term, value: resourceForAuxiliary(newIri) };
      }
      const [document, ...fragment] = term.value.split("#");
      return document === oldIri
        ? { ...term, value: [newIri, ...fragment].join("#") }
        : term;
    };
    const quads = store.readQuads(meta.key).map((quad) => ({
      ...quad,
      subject: follow(quad.subject),
      object:
        quad.predicate.value === ACL_AGENT ? quad.object : follow(quad.object),
    }));
    return store.writeQuads(target, quads, {
      contentType: meta.contentType,
      size: meta.size,
    });
  }

  /** Note that the auxiliary at `path` is the same as the one at `twin`. */
  #recordTwin(path: string, twin: string, etag: string): void {
    this.#sql.exec(
      `INSERT OR REPLACE INTO webdav_aux_twins (path, twin, etag)
       VALUES (?, ?, ?)`,
      path,
      twin,
      etag,
    );
  }

  /** Whether `path` still has what a `MOVE` left there or carried from `twin`. */
  #isUnchangedTwin(store: Store, path: string, twin: string): boolean {
    const row = this.#sql
      .exec<{
        etag: string;
      }>(
        "SELECT etag FROM webdav_aux_twins WHERE path = ? AND twin = ?",
        path,
        twin,
      )
      .toArray()[0];
    return row !== undefined && store.head(path)?.etag === row.etag;
  }

  /**
   * Forget the twins of an auxiliary, or of each one in a container, when it goes
   * with its resource. A later resource of that name has nothing to do with them.
   */
  #forgetTwins(path: string): void {
    const isGone = (column: "path" | "twin") =>
      isContainer(path)
        ? `substr(${column}, 1, length(?1)) = ?1`
        : `${column} = ?1`;
    this.#sql.exec(
      `DELETE FROM webdav_aux_twins WHERE ${isGone("path")} OR ${isGone("twin")}`,
      path,
    );
  }

  /**
   * Delete `path` and, when it is a container, every descendant (a prefix scan).
   * Used by COPY/MOVE to clear an overwritten destination and to drop a MOVE's
   * source; the per-key deletes outbox any displaced R2 blobs for GC. A
   * destination keeps its own access rules (`keepRules`): what replaces it must
   * not be open to more people.
   */
  #webdavDeleteTree(store: Store, path: string, keepRules = false): void {
    const kept = keepRules ? auxiliaryPaths(path) : [];
    if (isContainer(path)) {
      for (const { key } of store.list(path)) {
        if (!kept.includes(key)) store.delete(key, {});
      }
      this.#forgetTwins(path);
    } else {
      store.delete(path, {});
    }
    // Deleted resources take their dead properties and locks with them (covers
    // the MOVE source and an overwritten COPY/MOVE destination).
    this.#webdavProperties().removeTree(path);
    this.#webdavLocks().removeMembers(path);
  }

  // -- auxiliary resources ---------------------------------------------------

  /** The `.acl` and `.meta` of a resource go with it: a new one starts afresh. */
  #deleteAuxiliaries(store: Store, path: string): void {
    for (const auxiliary of auxiliaryPaths(path)) {
      if (store.head(auxiliary) !== null) store.delete(auxiliary, {});
      this.#forgetTwins(auxiliary);
    }
  }

  // -- write helpers ---------------------------------------------------------

  #replayed(): Response {
    return text(401, "DPoP proof replay detected", {
      "www-authenticate": 'DPoP error="invalid_token"',
      [INTERNAL_HEADERS.outcome]: PodOutcome.Replay,
    });
  }

  /**
   * Parse RDF into the quad store, or offload an opaque/oversized body to R2 —
   * without ever buffering a full blob in the DO.
   *
   * Routing keys off the declared `Content-Length`: a body known to fit the
   * SQLite-cell ceiling is read into memory (bounded) and, if it is RDF, parsed
   * into quads; anything larger is streamed straight to R2 as an opaque blob.
   * When the length is undeclared we read only up to the ceiling to classify it;
   * a body that overflows that probe cannot be sized to stream safely, so it is
   * rejected (411) rather than risk buffering it whole.
   */
  async #writeBody(
    store: Store,
    origin: string,
    path: string,
    request: Request,
    preconditions: Pick<WriteOptions, "ifMatch" | "ifNoneMatch" | "guard">,
  ): Promise<void> {
    await this.#writeResolvedBody(
      store,
      origin,
      path,
      request.body,
      request.headers.get("content-type"),
      parseContentLength(request.headers.get("content-length")),
      preconditions,
    );
  }

  /**
   * The request-independent core of {@link #writeBody}: route a body (already a
   * stream + declared content type/length) into the quad store or R2, with
   * identical RDF/blob classification and container-containment preservation.
   * The Solid `PUT`/`POST` path and the WebDAV façade share this so a `.ttl`
   * written over either door lands as a first-class quad resource and a JPEG
   * streams to R2 the same way.
   */
  async #writeResolvedBody(
    store: Store,
    origin: string,
    path: string,
    body: ReadableStream<Uint8Array> | null,
    contentTypeHeader: string | null,
    declared: number | null,
    preconditions: Pick<WriteOptions, "ifMatch" | "ifNoneMatch" | "guard">,
  ): Promise<void> {
    const contentType =
      contentTypeHeader?.split(";")[0]?.trim() ||
      (isContainer(path) ? "text/turtle" : "application/octet-stream");
    const rdfFormat = formatForMediaType(contentType);

    // Resolve the bytes to keep in memory (small bodies only) versus a body to
    // stream straight to R2. The declared length only fast-paths the
    // known-large case; for everything else we read the *actual* body up to the
    // ceiling rather than trust the header, so a understated `Content-Length`
    // cannot smuggle an oversized body into memory.
    let inlineBytes: Uint8Array | null;
    if (declared !== null && declared > store.maxInlineBytes) {
      // Known-large: stream to R2, never resident in the DO.
      inlineBytes = null;
    } else {
      // Small or undeclared: probe up to the ceiling, trusting nothing.
      const peeked = await readUpToLimit(body, store.maxInlineBytes);
      if (peeked.kind === "overflow") {
        // Too big to hold and unsized to stream — demand a Content-Length.
        throw new LengthRequiredError();
      }
      inlineBytes = peeked.bytes;
    }

    // A container is its description and the list of its members. Another kind of
    // body would replace both; an empty one only asks for the container.
    const isEmpty = inlineBytes?.byteLength === 0;
    if (isContainer(path)) {
      if (!rdfFormat && !isEmpty) throw new ContainerBodyError();
      if (!inlineBytes) throw new ContainerSizeError();
    }

    if (inlineBytes === null) {
      // Oversized (binary or RDF): stream the body straight through to R2.
      await store.putBlob(path, body ?? new Blob([]), {
        contentType,
        ...preconditions,
      });
      return;
    }

    if (!rdfFormat && !isContainer(path)) {
      // Small opaque body: already in hand, write it as a blob.
      await store.putBlob(path, inlineBytes, { contentType, ...preconditions });
      return;
    }

    const bodyText = new TextDecoder().decode(inlineBytes);
    const bodyType = rdfFormat ? contentType : "text/turtle";
    let quads: Quad[];
    try {
      quads = await parseRdf(bodyText, bodyType, {
        baseIRI: toIri(origin, path),
      });
    } catch (cause) {
      throw new MalformedBodyError("Malformed RDF body", { cause });
    }
    const stored = quads.map(quadToStored);
    // A container's `ldp:contains` listing is server-managed; clients never
    // send it, so a PUT that replaced all quads would orphan every child. Rather
    // than read the existing containment here — outside the write transaction,
    // where a concurrent child `POST` could slip a membership triple in between
    // the read and the write and have it silently dropped — hand the store a
    // `preserveWhere` predicate so it re-reads and merges containment atomically,
    // inside the transaction. We still re-assert the container type triples.
    const containerIri = toIri(origin, path);
    // Containment is entirely server-managed and already preserved atomically
    // above; strip any client-forged `ldp:contains` triples on the container
    // itself so they can't be persisted alongside the real listing.
    const withType = isContainer(path)
      ? [
          ...stored.filter((q) => !isContainsQuad(q, containerIri)),
          ...containerTypeQuads(containerIri),
        ]
      : stored;
    await store.putResource(path, inlineBytes, {
      quads: withType,
      contentType: bodyType,
      ...preconditions,
      ...(isContainer(path)
        ? { preserveWhere: (q: StoredQuad) => isContainsQuad(q, containerIri) }
        : {}),
    });
  }

  // -- containment -----------------------------------------------------------

  /**
   * Whether `path`'s immediate parent container already exists. The LDP door
   * auto-vivifies missing ancestors (`#ensureContainerChain`), but WebDAV's
   * Class 2 semantics (RFC 4918 §7.3, §9.3.1) require `PUT`/`MKCOL` to fail
   * with `409 Conflict` when the parent doesn't already exist (litmus
   * `put_no_parent`/`mkcol_no_parent`) — so the WebDAV backend closures check
   * this before writing, instead of calling `#ensureContainerChain` blind.
   */
  #hasExistingParent(store: Store, path: string): boolean {
    const parent = parentContainer(path);
    return parent === null || store.head(parent) !== null;
  }

  /**
   * Create the storage root of a new pod. A client must find it before the first
   * write: a WebDAV mount starts with a `PROPFIND` of it.
   */
  #ensureStorageRoot(store: Store, origin: string): void {
    const root = this.#storageRoot;
    if (store.head(root) !== null) return;
    store.transaction(() => {
      store.writeQuads(root, containerTypeQuads(toIri(origin, root)), {
        contentType: "text/turtle",
      });
      this.#ensureContainerChain(store, origin, root);
    });
  }

  /** Ensure every ancestor container of `key` exists and contains its child. */
  #ensureContainerChain(store: Store, origin: string, key: string): void {
    const parent = parentContainer(key);
    if (parent === null) return;

    // `parent` nearest-first up to the root container.
    const chain = [parent, ...ancestorContainers(parent)];

    // Create any missing containers, root-first.
    for (const container of [...chain].reverse()) {
      if (store.head(container) === null) {
        store.writeQuads(
          container,
          containerTypeQuads(toIri(origin, container)),
          {
            contentType: "text/turtle",
          },
        );
      }
    }

    // Link each container into its own parent, then the new resource into its
    // immediate parent. `ldp:contains` inserts are idempotent in the store.
    for (const container of chain) {
      const grandparent = parentContainer(container);
      if (grandparent !== null) {
        this.#setContainment(store, origin, grandparent, container, true);
      }
    }
    // Auxiliary resources (`.acl`/`.meta`) are not contained members per Solid;
    // listing them would leak the existence/paths of ACL documents to anyone
    // with container Read. Skip the containment triple for them.
    if (!hasReservedAuxiliarySuffix(key)) {
      this.#setContainment(store, origin, parent, key, true);
    }
  }

  /** Drop `key` from its parent container's `ldp:contains` listing. */
  #removeContainment(store: Store, origin: string, key: string): void {
    const parent = parentContainer(key);
    if (parent === null || store.head(parent) === null) return;
    this.#setContainment(store, origin, parent, key, false);
  }

  #setContainment(
    store: Store,
    origin: string,
    parent: string,
    child: string,
    present: boolean,
  ): void {
    const parentIri = toIri(origin, parent);
    const childIri = toIri(origin, child);
    const triple = iriQuad(parentIri, `${LDP}contains`, childIri);
    if (present) {
      store.patchQuads(
        parent,
        { deletes: [], inserts: [triple] },
        { contentType: "text/turtle" },
      );
    } else {
      store.patchQuads(
        parent,
        { deletes: [triple], inserts: [] },
        { contentType: "text/turtle" },
      );
    }
  }

  // -- notifications ---------------------------------------------------------

  /**
   * Accept a hibernatable WebSocket subscription. v1 channels carry only the
   * changed resource IRI (no body). The connecting agent's WebID is attached
   * to the socket — it survives hibernation — so `#broadcast` can WAC-filter
   * per subscriber.
   */
  #handleWebSocketUpgrade(agent: string | undefined): Response {
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ agent });
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    // Subscriptions are connection-scoped; a ping/keepalive is echoed, anything
    // else is acknowledged so clients can confirm the channel is live.
    if (typeof message === "string" && message === "ping") ws.send("pong");
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
  ): Promise<void> {
    // Compat dates before 2026-04-07 don't auto-complete the close handshake;
    // omitting this leaves the peer with a 1006 abnormal closure.
    try {
      ws.close(RESERVED_CLOSE_CODES.has(code) ? 1000 : code, reason);
    } catch {
      // Closing an already-closing socket throws; nothing left to do.
    }
  }

  /**
   * Whether `agent` may read `path`, reusing the same owner-bypass + WAC
   * evaluation every request path uses (`#decide` returns `null` for
   * "granted"). No `requestOrigin` is threaded through: a subscription is not
   * a browser-originated request against the resource, so origin-scoped trust
   * cannot widen it — the agent's own grant has to stand on its own.
   */
  #allowedToRead(
    store: Store,
    origin: string,
    path: string,
    agent: string | undefined,
  ): boolean {
    return this.#decide(store, origin, path, "read", agent, undefined) === null;
  }

  /**
   * Fan a change notification out to every connected subscriber authorized to
   * read the changed resource. An anonymous or unauthorized socket must not
   * learn that a private resource changed at all — the notification stream
   * would otherwise be a passive enumeration channel for pod contents.
   */
  #broadcast(
    store: Store,
    origin: string,
    path: string,
    objectIri: string,
    type: ChangeType,
  ): void {
    this.#notify(this.#readers(store, origin, path), objectIri, type);
  }

  /**
   * The connected subscribers that may read `path` now. For a resource that goes
   * away, ask before: its own access rules go with it.
   */
  #readers(store: Store, origin: string, path: string): WebSocket[] {
    // Sockets commonly share an agent (every anonymous one shares `undefined`),
    // and this loop is synchronous over an unchanged store inside the
    // single-threaded DO — so memoizing the decision *within one broadcast* is
    // equivalent to re-deciding per socket, without N ACL walks per write. The
    // map dies with the call: no decision is cached across requests.
    const decided = new Map<string | undefined, boolean>();
    return this.ctx.getWebSockets().filter((ws) => {
      const attachment = ws.deserializeAttachment() as {
        agent?: string;
      } | null;
      const agent = attachment?.agent;
      let allowed = decided.get(agent);
      if (allowed === undefined) {
        allowed = this.#allowedToRead(store, origin, path, agent);
        decided.set(agent, allowed);
      }
      return allowed;
    });
  }

  #notify(
    readers: readonly WebSocket[],
    objectIri: string,
    type: ChangeType,
  ): void {
    const notification = JSON.stringify({
      "@context": ACTIVITYSTREAMS,
      type,
      object: objectIri,
      published: new Date().toISOString(),
    });
    for (const ws of readers) {
      try {
        ws.send(notification);
      } catch {
        // A socket that is gone mid-broadcast is harmless; skip it.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Module-level helpers
// ---------------------------------------------------------------------------

const ALLOW = "GET, HEAD, OPTIONS, PUT, POST, PATCH, DELETE";

// `#server-delete-protect-root-container`: the storage root container MUST NOT
// be deletable, so its advertised `Allow` omits DELETE (and a DELETE against it
// is refused 405 — see the switch in `fetch`). Every other resource keeps the
// full method set.
const ALLOW_NO_DELETE = "GET, HEAD, OPTIONS, PUT, POST, PATCH";

/** The `Allow` method list for `path`, dropping DELETE for the storage root. */
function allowFor(path: string, storageRoot: string): string {
  return path === storageRoot ? ALLOW_NO_DELETE : ALLOW;
}

/**
 * Concrete RDF media types a container `POST` accepts, advertised on `OPTIONS`.
 * A bare catch-all wildcard is uninformative; listing the guaranteed
 * serializations (plus the wildcard for opaque bodies) lets clients pick a body
 * format they can produce.
 */
const ACCEPT_POST = "text/turtle, application/ld+json, */*";

/**
 * Whether a stored representation's `etag` satisfies an `If-None-Match` header
 * per RFC 7232 §3.2. `*` matches any current representation; otherwise the
 * header is a comma-separated list of entity-tags compared with the *weak*
 * comparison function — the `W/` prefix is ignored, so `W/"x"`, `"x"`, and a
 * list like `"a", "x"` all match the stored `"x"`.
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
 * it is absent or malformed (treated as "length unknown").
 */
function parseContentLength(header: string | null): number | null {
  // RFC 9110: Content-Length is 1*DIGIT. Reject anything `Number()` would coerce
  // loosely (whitespace, "", "0x10", "1e3", signs); a value past safe-integer
  // range is treated as undeclared so the bounded probe still backstops it.
  if (header === null || !/^\d+$/.test(header)) return null;
  const value = Number(header);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Read at most `limit` bytes from `body` to classify an undeclared-length body
 * without buffering an oversized one. Returns the buffered bytes if the body
 * ends within `limit`; signals `overflow` (cancelling the body) the moment it
 * exceeds `limit`. A body of exactly `limit` bytes still fits the cell.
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

/** Thrown from a delete guard to abort the transaction for a non-empty LDP container. */
class ContainerNotEmptyError extends Error {}

/** Translate a store/guard error into the WebDAV router's error vocabulary. */
function mapStoreError(error: unknown): Error {
  if (error instanceof PreconditionFailedError) {
    return new WebdavPreconditionFailed();
  }
  if (error instanceof ContainerNotEmptyError) {
    return new WebdavCollectionNotEmpty();
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** A JSON response body with the right content type. */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** A collection's COPY/MOVE destination must itself be a collection path. */
function collectionDest(from: string, to: string): string {
  return isContainer(from) && !to.endsWith("/") ? `${to}/` : to;
}

/**
 * To overwrite a collection is to delete it first. When the source is in it, the
 * source would go too. The router refuses this; the backend is a public seam.
 */
function refuseOwnCollection(from: string, to: string): void {
  if (isContainer(to) && from.startsWith(to)) {
    throw new WebdavResourceConflict("destination contains the source");
  }
}

/** Narrow WebDAV write preconditions to the store's write options. */
function webdavPreconditions(
  preconditions: WritePreconditions,
  isNew: () => boolean,
): Pick<WriteOptions, "ifMatch" | "ifNoneMatch" | "guard"> {
  const { guard } = preconditions;
  return {
    ...(guard !== undefined ? { guard: () => guard(isNew()) } : {}),
    ...(preconditions.ifMatch !== undefined
      ? { ifMatch: preconditions.ifMatch }
      : {}),
    ...(preconditions.ifNoneMatch !== undefined
      ? { ifNoneMatch: preconditions.ifNoneMatch }
      : {}),
  };
}

/** Thrown by `#writeBody` when an unsized body is too large to buffer or stream (→ 411). */
class LengthRequiredError extends Error {}

/** Thrown before a Solid write when its `If:` header does not parse (→ 400). */
class UnsupportedIfError extends Error {}

/** Thrown before or in a Solid write when a WebDAV lock governs it (→ 423). */
class WebdavLockedError extends Error {}

/** Thrown by `#writeBody` for a container body that is not RDF (→ 415). */
class ContainerBodyError extends Error {}

/** Thrown by `#writeBody` for an RDF container body that is too large (→ 413). */
class ContainerSizeError extends Error {}

/** Thrown by `#writeBody` when an RDF body does not parse (→ 400). */
class MalformedBodyError extends Error {}

/**
 * Thrown from a write's replay guard when its DPoP `jti` was already seen. It
 * propagates out of the store's write `transactionSync`, rolling the write back
 * with it, and is mapped to a `401` by {@link SolidPodObject.fetch}.
 */
class DpopReplayError extends Error {}

/**
 * Render a `WAC-Allow` value from the granted-mode sets (WAC §5.3.5):
 * `user="read write …",public="…"`. `write` implies `append`, so an `append`
 * token is emitted whenever `write` is granted. Each group is always quoted,
 * empty or not, in a stable mode order.
 */
function wacAllowHeader(
  userModes: ReadonlySet<AccessMode>,
  publicModes: ReadonlySet<AccessMode>,
): string {
  return `user="${formatModes(userModes)}",public="${formatModes(publicModes)}"`;
}

/** Order and stringify a mode set, expanding the `write ⇒ append` implication. */
function formatModes(modes: ReadonlySet<AccessMode>): string {
  const effective = new Set<AccessMode>(modes);
  if (effective.has("write")) effective.add("append");
  const order: AccessMode[] = ["read", "write", "append", "control"];
  return order.filter((m) => effective.has(m)).join(" ");
}

function baseHeaders(
  path: string,
  etag: string,
  contentType: string,
  allow: string,
  inboxIris: readonly string[] = [],
): Headers {
  const headers = new Headers({
    etag,
    "content-type": contentType,
    "accept-patch": "text/n3, application/sparql-update",
    // Solid `#server-allow-methods`: successful responses advertise the methods
    // the resource supports, the same list used by OPTIONS and the 405 path.
    allow,
  });
  const links = [
    isContainer(path)
      ? `<${LDP}BasicContainer>; rel="type", <${LDP}Resource>; rel="type"`
      : `<${LDP}Resource>; rel="type"`,
    ...inboxIris.map(inboxLinkHeader),
  ];
  headers.set("link", links.join(", "));
  return headers;
}

/** The `rdf:type` triples that make `iri` an LDP basic container. */
function containerTypeQuads(iri: string): StoredQuad[] {
  return [
    iriQuad(iri, RDF_TYPE, `${LDP}Resource`),
    iriQuad(iri, RDF_TYPE, `${LDP}Container`),
    iriQuad(iri, RDF_TYPE, `${LDP}BasicContainer`),
  ];
}

function ifMatchOf(request: Request): string | undefined {
  return request.headers.get("if-match") ?? undefined;
}

function ifNoneMatchOf(request: Request): string | undefined {
  return request.headers.get("if-none-match") ?? undefined;
}

/** Whether a `Link` header marks the POSTed resource as an LDP container. */
function linkIndicatesContainer(link: string | null): boolean {
  if (!link) return false;
  // Split into individual link-values at each "," that introduces a new
  // "<uri>", then require the container type URI and a `rel="type"` parameter
  // to appear in the *same* entry. Checking the header as a whole would let a
  // stray `rel="type"` on one link combine with an unrelated container URI on
  // another to produce a false positive.
  for (const entry of link.split(/,(?=\s*<)/)) {
    const start = entry.indexOf("<");
    const end = entry.indexOf(">", start + 1);
    if (start === -1 || end === -1) continue;
    const uri = entry.slice(start + 1, end).trim();
    if (uri !== `${LDP}Container` && uri !== `${LDP}BasicContainer`) {
      continue;
    }
    if (linkEntryRelIsType(entry.slice(end + 1))) return true;
  }
  return false;
}

/**
 * Whether a link-value's parameter string declares `rel="type"`. Parameters are
 * split on top-level `;` (respecting quoted values) before matching, so a
 * `rel=type` substring inside another parameter's quoted value (e.g.
 * `title="x; rel=type"`) is not mistaken for the rel parameter. `rel` is a
 * space-separated token list, so `rel="type other"` also counts.
 */
function linkEntryRelIsType(params: string): boolean {
  for (const param of splitLinkParams(params)) {
    const match = /^\s*rel\s*=\s*("([^"]*)"|'([^']*)'|[^;\s]+)\s*$/i.exec(
      param,
    );
    if (match === null) continue;
    const value = match[2] ?? match[3] ?? match[1] ?? "";
    if (value.toLowerCase().split(/\s+/).includes("type")) return true;
  }
  return false;
}

/** Split a link-value parameter string on top-level `;`, respecting quotes. */
function splitLinkParams(params: string): string[] {
  const parts: string[] = [];
  let inQuotes = false;
  let current = "";
  for (let i = 0; i < params.length; i++) {
    const char = params[i] as string;
    if (char === '"' && params[i - 1] !== "\\") {
      inQuotes = !inQuotes;
    }
    if (char === ";" && !inQuotes) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim() !== "") parts.push(current);
  return parts;
}
