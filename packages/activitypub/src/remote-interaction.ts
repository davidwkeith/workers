/**
 * `createRemoteInteraction` — the page another fediverse site opens on this
 * one when its visitor says "my account is over here" and presses Follow.
 *
 * Mastodon asks the visitor for their home server, looks for a template in that
 * server's WebFinger answer ({@link remoteInteractionLinks}), falls back to
 * `/authorize_interaction?uri=…`, and sends the browser there with the web
 * address of the profile or post. It does not say which button was pressed.
 *
 * Two rules shape this module:
 *
 * - **Only the owner gets an answer.** `uri` is chosen by whoever made the
 *   link, so nothing is fetched, shown or followed before
 *   {@link RemoteInteractionOptions.authenticateOwner} says the request is the
 *   owner's. The package ships no sign-in of its own.
 * - **A `GET` never follows.** It shows who would be followed; the follow needs
 *   the owner's press, whose form carries a token bound to that one account.
 *
 * @see spec/packages/activitypub.md § Remote interactions
 * @see https://w3id.org/fep/3b86
 */

import { hostFromUrl, type LogFields } from "@dwk/log";
import type { BackendRelationship } from "@dwk/mastodon-api";
import { readBodyCapped, safeFetch } from "@dwk/safe-fetch";

import { objectId, type JsonValue } from "./as2.js";
import { readRequestBodyCapped } from "./body.js";
import { INTERNAL_HEADERS, type ResolvedConfig } from "./config.js";
import { isHandleShaped, resolveHandleGuarded } from "./discovery.js";
import { forwardedConfig } from "./handler.js";
import { ActivityPubLogEvent } from "./log.js";
import { buildMastodonBackend } from "./mastodon-api.js";
import type { ActivityPubObject } from "./object.js";
import { signGetRequest } from "./signature.js";

/** Options for {@link createRemoteInteraction}. */
export interface RemoteInteractionOptions {
  /** The actor's resolved config (see `resolveConfig`), as for `createActivityPub`. */
  readonly config: ResolvedConfig;
  /** The per-actor Durable Object namespace, e.g. `env.ACTOR`. */
  readonly actor: DurableObjectNamespace<ActivityPubObject>;
  /**
   * Whether `request` comes from the owner. Return `true` to go on, or a
   * `Response` (a sign-in page, a redirect to one, a refusal) to send instead.
   * Called for every request, `GET` and `POST`, before anything else happens.
   *
   * A sign-in that redirects must bring the browser back with the query intact.
   */
  readonly authenticateOwner: (request: Request) => Promise<true | Response>;
  /** Secret that signs the form token. Domain-separated, so it can be shared. */
  readonly signingKey: string;
}

/** A WebFinger link with a URI template, for `@dwk/webfinger`'s `links`. */
export interface RemoteInteractionLink {
  readonly rel: string;
  readonly template: string;
}

/**
 * The WebFinger links that tell other sites where the page is. `url` is the
 * absolute address it is mounted at.
 *
 * - `ostatus…/subscribe` is what most fediverse software looks for.
 * - The FEP-3b86 `Follow` intent is what Mastodon looks for first.
 *
 * The FEP's `Like`, `Announce` and `Object` intents are not listed, because the
 * page cannot do those yet.
 */
export function remoteInteractionLinks(
  url: string,
): readonly RemoteInteractionLink[] {
  return [
    {
      rel: "http://ostatus.org/schema/1.0/subscribe",
      template: `${url}?uri={uri}`,
    },
    {
      rel: "https://w3id.org/fep/3b86/Follow",
      template: `${url}?uri={object}`,
    },
  ];
}

/** Long enough to read the page and decide; short enough to bound a leak. */
const FORM_TTL_SECONDS = 900;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_DOCUMENT_BYTES = 1024 * 1024;
const MAX_NAME_LENGTH = 100;

const ACTOR_TYPES: ReadonlySet<unknown> = new Set([
  "Person",
  "Group",
  "Service",
  "Organization",
  "Application",
]);

/** An account the owner can follow, as its own server describes it. */
interface RemoteAccount {
  readonly id: string;
  readonly name: string;
  readonly handle: string;
  /** Its web page, when on the same host as `id`; `id` otherwise. */
  readonly page: string;
  readonly approvesFollowers: boolean;
  readonly alsoKnownAs: readonly string[];
  readonly movedTo?: string;
}

type Target =
  | {
      readonly kind: "account";
      readonly account: RemoteAccount;
      readonly movedFrom?: RemoteAccount;
    }
  /** Something that is not an account: most often a post. */
  | { readonly kind: "object"; readonly id: string }
  /** An address on this site. */
  | { readonly kind: "self" }
  | { readonly kind: "unreachable" };

/** Create the remote-interaction handler (composition-contract shape). */
export function createRemoteInteraction(
  options: RemoteInteractionOptions,
): (
  request: Request,
  env?: unknown,
  ctx?: ExecutionContext,
) => Promise<Response> {
  const { config, actor, authenticateOwner, signingKey } = options;
  if (!actor) {
    throw new Error(
      "@dwk/activitypub: missing required Durable Object binding `ACTOR`",
    );
  }
  if (!signingKey) {
    throw new Error(
      "@dwk/activitypub: createRemoteInteraction needs a `signingKey`",
    );
  }
  const me = config.iris.id;
  const myHandle = `@${config.actor.username}@${new URL(config.baseUrl).host}`;
  const backend = buildMastodonBackend({ config, actor });

  /** The owner's state for each of `ids`, or `null` when it cannot be read. */
  const relationships = async (
    ids: readonly string[],
  ): Promise<readonly BackendRelationship[] | null> => {
    const states = (await backend.relationships?.(ids)) ?? [];
    return states.length === ids.length ? states : null;
  };

  /** Follow `id`, unless it is already followed, requested or blocked. */
  const follow = async (
    id: string,
  ): Promise<"followed" | "unchanged" | "failed"> => {
    const response = await actor.get(actor.idFromName(me)).fetch(
      new Request(config.iris.outbox, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
          [INTERNAL_HEADERS.publish]: "1",
          [INTERNAL_HEADERS.followOnce]: "1",
        },
        body: JSON.stringify({ type: "Follow", object: id }),
      }),
    );
    await response.body?.cancel();
    if (!response.ok) return "failed";
    return response.status === 201 ? "followed" : "unchanged";
  };

  const emit = (level: "info" | "warn", fields: LogFields): void => {
    config.logger[level](ActivityPubLogEvent.RemoteInteraction, fields);
    config.metrics.count(ActivityPubLogEvent.RemoteInteraction, fields);
  };

  const show = async (url: URL): Promise<Response> => {
    // `acct` is what older software sends for an account.
    const uri = (
      url.searchParams.get("uri") ??
      url.searchParams.get("acct") ??
      ""
    ).trim();
    if (!uri) {
      return page(
        400,
        "Nothing to follow",
        "<p>The address does not name an account. Start again from the other site.</p>",
      );
    }
    const target = await resolveTarget(uri, config);
    if (target.kind === "unreachable") {
      emit("warn", { outcome: "unreachable", host: hostOf(uri) });
      return page(
        502,
        "Account not found",
        `<p>This site could not read an account at ${code(uri)}. The other server may be slow, or it may refuse this site.</p>`,
      );
    }
    if (target.kind === "self") {
      return page(
        200,
        "This is your own site",
        `<p>${code(uri)} is on this site, and you are ${escapeHtml(myHandle)}.</p>`,
      );
    }
    if (target.kind === "object") {
      return page(
        200,
        "Not possible here yet",
        `<p>${link(target.id)} is not an account. It is probably a post.</p>
<p>From this page you can only follow accounts. You cannot reply to a post, like it or boost it here yet.</p>`,
      );
    }

    const { account, movedFrom } = target;
    const states = await relationships(
      movedFrom ? [account.id, movedFrom.id] : [account.id],
    );
    const state = states?.[0];
    // Without the state there is no telling whether the owner blocks it.
    if (!states || !state) {
      emit("warn", { outcome: "failed", host: hostOf(account.id) });
      return page(
        500,
        "Something went wrong",
        "<p>This site could not read whom you follow and block. Reload the page to try again.</p>",
      );
    }
    const about = `<p><strong>${escapeHtml(account.name)}</strong><br>${escapeHtml(account.handle)}<br>${link(account.page)}</p>${
      movedFrom
        ? `\n<p>${escapeHtml(movedFrom.handle)} moved to this account.</p>`
        : ""
    }${state.followedBy ? "\n<p>This account follows you.</p>" : ""}`;
    // A block of the old account still says that the owner wants no contact.
    if (states.some(({ blocking }) => blocking)) {
      return page(
        200,
        "You block this account",
        `${about}${
          movedFrom && !state.blocking
            ? `\n<p>You block its old address, ${escapeHtml(movedFrom.handle)}.</p>`
            : ""
        }\n<p>Unblock it first if you want to follow it.</p>`,
      );
    }
    if (state.following) {
      return page(200, "You follow this account", about);
    }
    if (state.requested) {
      return page(
        200,
        "Follow request sent",
        `${about}\n<p>It now waits for an answer from ${escapeHtml(new URL(account.id).host)}.${
          account.approvesFollowers ? " A person must approve it." : ""
        }</p>`,
      );
    }
    const token = await signFollow(signingKey, me, account.id);
    return page(
      200,
      "Follow this account?",
      `${about}${
        account.approvesFollowers
          ? "\n<p>This account approves each follower, so the follow can wait for an answer.</p>"
          : ""
      }
<form method="post">
<input type="hidden" name="actor" value="${escapeHtml(account.id)}">
<input type="hidden" name="token" value="${escapeHtml(token)}">
<button>Follow</button> as ${escapeHtml(myHandle)}
</form>`,
    );
  };

  const submit = async (request: Request, url: URL): Promise<Response> => {
    const body = await readRequestBodyCapped(request);
    const form = new URLSearchParams(
      body === null ? "" : new TextDecoder().decode(body),
    );
    const id = form.get("actor") ?? "";
    if (
      isCrossSite(request, url) ||
      !(await verifyFollow(signingKey, me, id, form.get("token") ?? ""))
    ) {
      emit("warn", { outcome: "refused" });
      return page(
        403,
        "This page expired",
        "<p>Nothing was sent. Start again from the other site.</p>",
      );
    }
    const outcome = await follow(id);
    emit(outcome === "failed" ? "warn" : "info", { outcome, host: hostOf(id) });
    if (outcome === "failed") {
      return page(
        500,
        "The follow was not sent",
        "<p>Something went wrong on this site. Go back and try again.</p>",
      );
    }
    // Back to the same page, which now shows the new state, so that a reload
    // does not submit the form again. A path that began with `//` would name
    // another host.
    return new Response(null, {
      status: 303,
      headers: {
        location: `${url.pathname.replace(/^\/+/, "/")}${url.search}`,
        "cache-control": "no-store",
      },
    });
  };

  return async (request) => {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "GET, POST" },
      });
    }
    const owner = await authenticateOwner(request);
    // Compared with `true`: a hook that returns some other truthy value by
    // mistake must not let everyone in.
    if (owner !== true) {
      return owner instanceof Response
        ? owner
        : page(403, "Not authorized", "<p>Only the owner can use this.</p>");
    }
    const url = new URL(request.url);
    return method === "GET" ? show(url) : submit(request, url);
  };
}

// -- resolving `uri` ---------------------------------------------------------

/**
 * Find out what `uri` is. It is a stranger's choice, so every request goes
 * through `safeFetch`, and an account counts only when the server that owns its
 * id is the one that described it.
 */
async function resolveTarget(
  uri: string,
  config: ResolvedConfig,
): Promise<Target> {
  // A Worker cannot fetch its own hostname, and there is nothing to ask.
  const myHost = new URL(config.baseUrl).host;
  let address: string | null = uri;
  if (isHandleShaped(uri)) {
    if (uri.toLowerCase().endsWith(`@${myHost}`)) return { kind: "self" };
    address = await resolveHandleGuarded(
      uri,
      async (input, init) =>
        (
          await safeFetch(config.fetch, String(input), init ?? {}, {
            allowedSchemes: ["https:"],
            timeoutMs: FETCH_TIMEOUT_MS,
          })
        ).response,
      config.userAgent,
    );
  }
  if (address === null || !URL.canParse(address)) {
    return { kind: "unreachable" };
  }
  if (new URL(address).host === myHost) return { kind: "self" };
  const doc = await fetchObject(address, config);
  if (!doc) return { kind: "unreachable" };
  const account = toAccount(doc);
  if (!account) return { kind: "object", id: doc.id };
  if (account.movedTo) {
    // Show the account that would really be followed. The Durable Object makes
    // the same check before it sends a `Follow` to a new address (#645).
    const next = await fetchObject(account.movedTo, config);
    const moved = next ? toAccount(next) : null;
    if (moved && !moved.movedTo && moved.alsoKnownAs.includes(account.id)) {
      return { kind: "account", account: moved, movedFrom: account };
    }
  }
  return { kind: "account", account };
}

type ObjectDocument = Record<string, unknown> & { readonly id: string };

/**
 * Read the AS2 object at `url`. A web address (`https://host/@name`) answers
 * with an object whose `id` is another address, so that one is read too: only
 * the document at the id itself may say what the id is.
 *
 * The answer must also come from the id's own origin. Otherwise a redirect that
 * leads off that server (an open redirect) could make another server's document
 * count as its own.
 */
async function fetchObject(
  url: string,
  config: ResolvedConfig,
): Promise<ObjectDocument | null> {
  const first = await fetchDocument(url, config);
  if (!first) return null;
  const { id } = first.doc;
  if ((id === url || id === first.url) && isSameOrigin(id, first.url)) {
    return first.doc;
  }
  const second = await fetchDocument(id, config);
  return second && second.doc.id === id && isSameOrigin(id, second.url)
    ? second.doc
    : null;
}

function isSameOrigin(a: string, b: string): boolean {
  return (
    URL.canParse(a) &&
    URL.canParse(b) &&
    new URL(a).origin === new URL(b).origin
  );
}

async function fetchDocument(
  url: string,
  config: ResolvedConfig,
): Promise<{ doc: ObjectDocument; url: string } | null> {
  try {
    const { response, url: finalUrl } = await safeFetch(
      config.fetch,
      url,
      {
        headers: {
          // Servers in Mastodon's authorized-fetch mode refuse an unsigned GET.
          ...(config.privateKeyPem
            ? await signGetRequest(url, {
                keyId: config.iris.keyId,
                privateKeyPem: config.privateKeyPem,
              })
            : {}),
          accept: "application/activity+json",
          "user-agent": config.userAgent,
        },
      },
      { allowedSchemes: ["https:"], timeoutMs: FETCH_TIMEOUT_MS },
    );
    // Not `application/json`: a file that someone uploaded to the server must
    // not pass for a document of the server's own.
    const type = response.headers.get("content-type") ?? "";
    if (
      !response.ok ||
      !/^application\/(?:activity|ld)\+json\s*(?:;|$)/i.test(type)
    ) {
      await response.body?.cancel();
      return null;
    }
    const body = await readBodyCapped(response, MAX_DOCUMENT_BYTES);
    const doc: unknown = body === null ? null : JSON.parse(body);
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
    return typeof (doc as Record<string, unknown>).id === "string"
      ? { doc: doc as ObjectDocument, url: finalUrl }
      : null;
  } catch {
    return null;
  }
}

/** The account in `doc`, or `null` when it is something else. */
function toAccount(doc: ObjectDocument): RemoteAccount | null {
  const types = Array.isArray(doc.type) ? doc.type : [doc.type];
  if (!types.some((type) => ACTOR_TYPES.has(type))) return null;
  // Without an inbox there is nowhere to send a follow.
  if (typeof doc.inbox !== "string") return null;
  const { host, pathname } = new URL(doc.id);
  // The handle is built from the id's own host. A name that the document only
  // claims (`webfinger`, a full handle in `name`) could be someone else's.
  // For the same reason neither part of a username may look like a host.
  const username =
    [plain(doc.preferredUsername), pathname.split("/").pop() ?? ""]
      .map((part) => part.replace(/^@/, ""))
      .find((part) => /^[^\s@/]+$/.test(part)) ?? host;
  const handle = `@${username}@${host}`;
  const urls = Array.isArray(doc.url) ? doc.url : [doc.url];
  const page = urls.find(
    (url): url is string =>
      typeof url === "string" &&
      URL.canParse(url) &&
      new URL(url).protocol === "https:" &&
      new URL(url).host === host,
  );
  const aliases = Array.isArray(doc.alsoKnownAs)
    ? doc.alsoKnownAs
    : [doc.alsoKnownAs];
  const movedTo = objectId(doc.movedTo as JsonValue | undefined);
  return {
    id: doc.id,
    name: plain(doc.name) || handle,
    handle,
    page: page ?? doc.id,
    approvesFollowers: doc.manuallyApprovesFollowers === true,
    alsoKnownAs: aliases.filter(
      (alias): alias is string => typeof alias === "string",
    ),
    ...(movedTo && movedTo !== doc.id ? { movedTo } : {}),
  };
}

/**
 * Remote text on one line: no control or text-direction characters. U+200D
 * stays, because it joins the parts of an emoji.
 */
function plain(value: unknown): string {
  if (typeof value !== "string") return "";
  return [...value.replace(/(?!\u200d)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim()]
    .slice(0, MAX_NAME_LENGTH)
    .join("");
}

/** The host of an address or handle, for logs. */
function hostOf(uri: string): string {
  return hostFromUrl(uri) ?? "unknown";
}

// -- the form ----------------------------------------------------------------

/** Whether a browser says that the form was not submitted from this site. */
function isCrossSite(request: Request, url: URL): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return true;
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  // Hosts, not origins: behind a TLS proxy `request.url` can be `http:`.
  return !URL.canParse(origin) || new URL(origin).host !== url.host;
}

async function followMac(
  key: string,
  me: string,
  target: string,
  expires: string,
): Promise<string> {
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    hmac,
    // JSON keeps the fields apart whatever they contain.
    encoder.encode(
      JSON.stringify(["dwk-remote-follow:v1", me, target, expires]),
    ),
  );
  return [...new Uint8Array(mac)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function signFollow(
  key: string,
  me: string,
  target: string,
): Promise<string> {
  const expires = String(Math.floor(Date.now() / 1000) + FORM_TTL_SECONDS);
  return `${expires}.${await followMac(key, me, target, expires)}`;
}

async function verifyFollow(
  key: string,
  me: string,
  target: string,
  token: string,
): Promise<boolean> {
  const [expires = "", mac = ""] = token.split(".");
  if (!target || !(Number(expires) > Date.now() / 1000)) return false;
  const expected = await followMac(key, me, target, expires);
  if (mac.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < mac.length; i++) {
    diff |= mac.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

// -- HTML --------------------------------------------------------------------

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function code(value: string): string {
  return `<code>${escapeHtml(plain(value))}</code>`;
}

/** A link that shows its own address, percent-encoded as a browser would. */
function link(address: string): string {
  const href = escapeHtml(new URL(address).href);
  return `<a href="${href}">${href}</a>`;
}

function page(status: number, title: string, body: string): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${title}</title></head>
<body>
<h1>${title}</h1>
${body}
</body>
</html>
`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "x-content-type-options": "nosniff",
        // Not `no-referrer`: browsers then send `Origin: null` with the form,
        // which `isCrossSite` refuses.
        "referrer-policy": "same-origin",
      },
    },
  );
}
