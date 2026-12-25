/**
 * `createRemoteInteraction` — the page another fediverse site opens on this
 * one when its visitor says "my account is over here" and presses Follow.
 *
 * Mastodon asks the visitor for their home server, looks for a template in that
 * server's WebFinger answer ({@link remoteInteractionLinks}), falls back to
 * `/authorize_interaction?uri=…`, and sends the browser there with the web
 * address of the profile or post. It does not say which button was pressed, so
 * the page for a post offers reply, like and boost.
 *
 * Two rules shape this module:
 *
 * - **Only the owner gets an answer.** `uri` is chosen by whoever made the
 *   link, so nothing is fetched, shown or followed before
 *   {@link RemoteInteractionOptions.authenticateOwner} says the request is the
 *   owner's. The package ships no sign-in of its own.
 * - **A `GET` changes nothing.** It shows the account or the post; each action
 *   needs the owner's press, whose form carries a token bound to what was shown.
 *
 * While a follow waits for its answer, the page asks this site (never the other
 * server) for the state, and shows the answer when it comes.
 *
 * @see spec/packages/activitypub.md § Remote interactions
 * @see https://w3id.org/fep/3b86
 */

import { hostFromUrl, type LogFields } from "@dwk/log";
import type { BackendRelationship } from "@dwk/mastodon-api";

import { objectId, type JsonValue } from "./as2.js";
import { readRequestBodyCapped } from "./body.js";
import type { ResolvedConfig } from "./config.js";
import { ActivityPubLogEvent } from "./log.js";
import {
  buildMastodonBackend,
  publishOnce,
  type ClientViewer,
  type NamedPost,
} from "./mastodon-api.js";
import type { ActivityPubObject } from "./object.js";
import {
  fetchObject,
  isActorDocument,
  resolveObject,
  type ObjectDocument,
} from "./remote-object.js";
import { toPost, type PostDocument } from "./remote-post.js";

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
 * - The FEP's `Object` intent is for a post. Its `Like` and `Announce` intents
 *   are not listed: the page is the same for each of them.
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
    {
      rel: "https://w3id.org/fep/3b86/Object",
      template: `${url}?uri={object}`,
    },
  ];
}

const MAX_NAME_LENGTH = 100;
/** As in Mastodon, and as for a post from an app. */
const MAX_REPLY_LENGTH = 500;

/** Who can see a reply, the widest first. */
const REPLY_AUDIENCES = [
  ["public", "Everyone"],
  ["unlisted", "Everyone, but not in public timelines"],
  ["private", "Your followers and the people you mention"],
  ["direct", "Only the people you mention"],
] as const;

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
  | {
      readonly kind: "post";
      readonly post: PostDocument;
      readonly author: RemoteAccount;
      readonly page: string;
    }
  /** Something that is neither: a list, say. */
  | { readonly kind: "object"; readonly id: string }
  /** An address on this site that is not a post of the owner. */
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
    try {
      const follow = { type: "Follow", object: id };
      return (await publishOnce(config, actor, follow))
        ? "followed"
        : "unchanged";
    } catch {
      return "failed";
    }
  };

  /**
   * The owner's own post at `uri`, which another site shows too. A Worker cannot
   * fetch its own hostname, so it is read from the Durable Object.
   */
  const ownTarget = async (uri: string): Promise<Target> => {
    const doc = (await backend.named.own(uri)) as ObjectDocument | null;
    const post = doc && toPost(doc, config.iris.followers);
    if (!post || post.author !== me) return { kind: "self" };
    return {
      kind: "post",
      post,
      author: {
        id: me,
        name: config.actor.name ?? myHandle,
        handle: myHandle,
        page: me,
        approvesFollowers: false,
        alsoKnownAs: [],
      },
      page: webPage(doc),
    };
  };

  /** The forms for a post. `draft` is `text` or a reply that was refused. */
  const postForms = async (
    facts: PostFacts,
    viewer: ClientViewer,
    draft: { readonly text: string; readonly visibility?: string },
  ): Promise<string> => {
    const subject = JSON.stringify(facts);
    const signed = `<input type="hidden" name="post" value="${escapeHtml(subject)}">
<input type="hidden" name="token" value="${escapeHtml(await signForm("post", signingKey, me, subject))}">`;
    const like = viewer.liked
      ? `<button name="action" value="unlike">Take back your like</button>`
      : `<button name="action" value="like">Like</button>`;
    const boost = viewer.boosted
      ? `<button name="action" value="unboost">Take back your boost</button>`
      : facts.open
        ? `<button name="action" value="boost">Boost</button>`
        : "";
    const audiences = replyAudiences(facts)
      .map(
        ([value, label]) =>
          `<option value="${value}"${value === draft.visibility ? " selected" : ""}>${label}</option>`,
      )
      .join("");
    return `<form method="post">
${signed}
${like} ${boost}
</form>
<form method="post">
${signed}
<p><label for="text">Your reply</label><br>
<textarea id="text" name="text" rows="6" cols="40" maxlength="${MAX_REPLY_LENGTH}" required>${escapeHtml(draft.text)}</textarea></p>
<p><label for="visibility">Who can see it</label><br>
<select id="visibility" name="visibility">${audiences}</select></p>${
      facts.warning === undefined
        ? ""
        : `\n<p>Your reply gets the same content warning: ${escapeHtml(facts.warning)}</p>`
    }
<button name="action" value="reply">Reply</button> as ${escapeHtml(myHandle)}
</form>`;
  };

  const showPost = async (
    target: Extract<Target, { kind: "post" }>,
  ): Promise<Response> => {
    const { post, author } = target;
    const state = (await relationships([author.id]))?.[0];
    const viewer = await backend.named.viewer(post.id).catch(() => null);
    // Without the state there is no telling whether the owner blocks the author.
    if (!state || !viewer) {
      emit("warn", { outcome: "failed", host: hostOf(post.id) });
      return page(
        500,
        "Something went wrong",
        "<p>This site could not read what you did with this post. Reload the page to try again.</p>",
      );
    }
    const text =
      post.warning === undefined
        ? post.lines
        : [`Content warning: ${post.warning}`];
    const about = `<p><strong>${escapeHtml(author.name)}</strong><br>${escapeHtml(author.handle)}<br>${link(target.page)}</p>${
      text.length === 0
        ? ""
        : `\n<blockquote>${text.map((line) => escapeHtml(plain(line, Infinity))).join("<br>")}</blockquote>`
    }`;
    if (state.blocking || state.blockingServer) {
      return page(
        200,
        state.blocking
          ? "You block this account"
          : "You block the server of this account",
        `${about}\n<p>Unblock it first if you want to reply to its posts, or like or boost them.</p>`,
      );
    }
    const open = post.widest === "public" || post.widest === "unlisted";
    // As in Mastodon, a reply starts with who gets it. For the owner's own post,
    // these are the people in it.
    const names =
      author.id === me
        ? post.mentions.flatMap(({ handle, id }) => (id === me ? [] : [handle]))
        : [author.handle];
    const done = [
      ...(viewer.liked ? ["You like this post."] : []),
      ...(viewer.boosted ? ["You boosted this post."] : []),
      ...(open ? [] : ["This post is not public, so you cannot boost it."]),
      ...(post.isPoll ? ["You cannot vote from this page."] : []),
    ];
    const forms = await postForms(
      {
        object: post.id,
        author: author.id,
        ...(post.audience ? { audience: post.audience } : {}),
        handle: author.handle.slice(1).toLowerCase(),
        page: author.page,
        open,
        widest: post.widest,
        ...(post.warning === undefined ? {} : { warning: post.warning }),
      },
      viewer,
      { text: names.map((name) => `${name} `).join("") },
    );
    return page(
      200,
      "Reply, like or boost?",
      `${about}${done.map((line) => `\n<p>${line}</p>`).join("")}\n${forms}`,
    );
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
        "Nothing to show",
        "<p>The address does not name an account or a post. Start again from the other site.</p>",
      );
    }
    const resolved = await resolveTarget(uri, config);
    const target =
      resolved.kind === "self"
        ? await ownTarget(uri).catch(() => null)
        : resolved;
    if (!target) {
      emit("warn", { outcome: "failed", host: hostOf(uri) });
      return page(
        500,
        "Something went wrong",
        "<p>This site could not read your post. Reload the page to try again.</p>",
      );
    }
    if (target.kind === "unreachable") {
      emit("warn", { outcome: "unreachable", host: hostOf(uri) });
      return page(
        502,
        "Not found",
        `<p>This site could not read an account or a post at ${code(uri)}. The other server may be slow, or it may refuse this site.</p>`,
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
        "Not possible here",
        `<p>${link(target.id)} is not an account or a post.</p>`,
      );
    }
    if (target.kind === "post") return showPost(target);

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
    if (state.blockingServer && !state.blocking) {
      return page(
        200,
        "You block the server of this account",
        `${about}\n<p>Unblock it first if you want to follow this account.</p>`,
      );
    }
    // A block of the old account still says that the owner wants no contact. One
    // of its old server does not.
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
        `${about}\n<p id="answer" role="status" data-account="${escapeHtml(account.id)}" data-host="${escapeHtml(new URL(account.id).host)}">It now waits for an answer from ${escapeHtml(new URL(account.id).host)}.${
          account.approvesFollowers ? " A person must approve it." : ""
        }</p>
<noscript><p>Reload this page to see the answer.</p></noscript>`,
        WAIT_FOR_ANSWER,
      );
    }
    const token = await signForm("follow", signingKey, me, account.id);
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

  /**
   * `?check=<account id>`: the state of one follow, for the script of the page
   * that waits for the answer. Read from this site only, so a page that stays
   * open sends nothing to the other server.
   */
  const check = async (id: string): Promise<Response> => {
    const state = (await relationships([id]))?.[0];
    return Response.json(
      state
        ? { following: state.following, requested: state.requested }
        : { error: "unavailable" },
      {
        status: state ? 200 : 500,
        headers: {
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      },
    );
  };

  const submit = async (request: Request, url: URL): Promise<Response> => {
    const body = await readRequestBodyCapped(request);
    const form = new URLSearchParams(
      body === null ? "" : new TextDecoder().decode(body),
    );
    const id = form.get("actor") ?? "";
    const post = form.get("post");
    if (
      isCrossSite(request, url) ||
      !(await verifyForm(
        post === null ? "follow" : "post",
        signingKey,
        me,
        post ?? id,
        form.get("token") ?? "",
      ))
    ) {
      emit("warn", { outcome: "refused" });
      return page(
        403,
        "This page expired",
        `<p>Nothing was sent. Start again from the other site.</p>${isCrossSite(request, url) ? "" : unsentText(form)}`,
      );
    }
    if (post !== null) {
      return submitPost(form, JSON.parse(post) as PostFacts, url);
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
    return backTo(url);
  };

  /** Do what the owner pressed on the page of a post. */
  const submitPost = async (
    form: URLSearchParams,
    facts: PostFacts,
    url: URL,
  ): Promise<Response> => {
    const action = form.get("action") ?? "";
    const host = hostOf(facts.object);
    const failed = () => {
      emit("warn", { outcome: "failed", host });
      return page(
        500,
        "Something went wrong",
        `<p>Nothing was sent. Go back and try again.</p>${unsentText(form)}`,
      );
    };
    const state = (await relationships([facts.author]))?.[0];
    if (!state) return failed();
    // Blocked after the page was shown: the page says so.
    if (state.blocking || state.blockingServer) return backTo(url);
    try {
      if (action === "reply") return await sendReply(form, facts);
      const change = POST_ACTIONS[action];
      if (!change) return failed();
      await backend.named.interact(facts, ...change);
      emit("info", { outcome: action, host });
      return backTo(url);
    } catch {
      return failed();
    }
  };

  const sendReply = async (
    form: URLSearchParams,
    facts: PostFacts,
  ): Promise<Response> => {
    // A browser sends each line break of a form as two characters.
    const text = (form.get("text") ?? "").replaceAll("\r\n", "\n").trim();
    const visibility = replyAudiences(facts).find(
      ([value]) => value === form.get("visibility"),
    )?.[0];
    const refuse = async (why: string) =>
      page(
        422,
        "The reply was not sent",
        `<p>${escapeHtml(why)}</p>\n${await postForms(
          facts,
          await backend.named.viewer(facts.object),
          { text, visibility },
        )}`,
      );
    if (!text) return refuse("Write something first.");
    if (text.length > MAX_REPLY_LENGTH) {
      return refuse(`It is longer than ${MAX_REPLY_LENGTH} characters.`);
    }
    // Never wider than the owner chose, so never a default.
    if (!visibility) return refuse("Choose who can see it.");
    const sent = await backend.named.reply(facts, {
      status: text,
      visibility,
      ...(facts.warning === undefined
        ? {}
        : { spoilerText: facts.warning, sensitive: true }),
      // One form sends one text once, also after Back.
      idempotencyKey: JSON.stringify([form.get("token"), visibility, text]),
    });
    if ("refused" in sent) {
      return refuse(sent.message.replace(/^Validation failed: /, ""));
    }
    emit("info", { outcome: "replied", host: hostOf(facts.object) });
    return page(
      200,
      "Your reply was sent",
      `<p>It answers this post by @${escapeHtml(facts.handle)}:<br>${link(facts.object)}</p>`,
    );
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
    if (method === "POST") return submit(request, url);
    const checked = url.searchParams.get("check");
    return checked ? check(checked) : show(url);
  };
}

/**
 * Back to the same page, which now shows the new state, so that a reload does
 * not submit the form again. A path that began with `//` would name another
 * host.
 */
function backTo(url: URL): Response {
  return new Response(null, {
    status: 303,
    headers: {
      location: `${url.pathname.replace(/^\/+/, "/")}${url.search}`,
      "cache-control": "no-store",
    },
  });
}

/**
 * What the page read about a post, signed into its forms. The submit then needs
 * no second answer from the other server.
 */
interface PostFacts extends NamedPost {
  readonly widest: PostDocument["widest"];
  readonly warning?: string;
}

const POST_ACTIONS: Readonly<
  Record<string, readonly ["favourite" | "reblog", boolean]>
> = {
  like: ["favourite", true],
  unlike: ["favourite", false],
  boost: ["reblog", true],
  unboost: ["reblog", false],
};

/** The reply in a form that cannot be sent, for the owner to copy. */
function unsentText(form: URLSearchParams): string {
  const text = form.get("text");
  return form.get("action") === "reply" && text
    ? `\n<p><label for="text">Your reply</label><br>
<textarea id="text" rows="6" cols="40" readonly>${escapeHtml(text)}</textarea></p>`
    : "";
}

/** A reply is never for more people than the post that it answers. */
function replyAudiences({ widest }: PostFacts) {
  return REPLY_AUDIENCES.slice(
    REPLY_AUDIENCES.findIndex(([value]) => value === widest),
  );
}

// -- resolving `uri` ---------------------------------------------------------

/** Find out what `uri` is, as the server that owns it describes it. */
async function resolveTarget(
  uri: string,
  config: ResolvedConfig,
): Promise<Target> {
  const doc = await resolveObject(uri, config);
  if (doc === "self") return { kind: "self" };
  if (!doc) return { kind: "unreachable" };
  const account = toAccount(doc);
  if (!account) return resolvePost(doc, config);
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

async function resolvePost(
  doc: ObjectDocument,
  config: ResolvedConfig,
): Promise<Target> {
  const post = toPost(doc);
  if (!post) return { kind: "object", id: doc.id };
  const authorDoc = await fetchObject(post.author, config);
  const author = authorDoc && toAccount(authorDoc);
  // `toPost` checked the author's address, so the document must have it too.
  if (!author || author.id !== post.author) return { kind: "unreachable" };
  return { kind: "post", post, author, page: webPage(doc) };
}

/** The web page of `doc`, when on the same host as its id; the id otherwise. */
function webPage(doc: ObjectDocument): string {
  const urls = Array.isArray(doc.url) ? doc.url : [doc.url];
  return (
    urls.find(
      (url): url is string =>
        typeof url === "string" &&
        URL.canParse(url) &&
        new URL(url).protocol === "https:" &&
        new URL(url).host === new URL(doc.id).host,
    ) ?? doc.id
  );
}

/** The account in `doc`, or `null` when it is something else. */
function toAccount(doc: ObjectDocument): RemoteAccount | null {
  if (!isActorDocument(doc)) return null;
  const { host, pathname } = new URL(doc.id);
  // The handle is built from the id's own host. A name that the document only
  // claims (`webfinger`, a full handle in `name`) could be someone else's.
  // For the same reason neither part of a username may look like a host.
  const username =
    [plain(doc.preferredUsername), pathname.split("/").pop() ?? ""]
      .map((part) => part.replace(/^@/, ""))
      .find((part) => /^[^\s@/]+$/.test(part)) ?? host;
  const handle = `@${username}@${host}`;
  const aliases = Array.isArray(doc.alsoKnownAs)
    ? doc.alsoKnownAs
    : [doc.alsoKnownAs];
  const movedTo = objectId(doc.movedTo as JsonValue | undefined);
  return {
    id: doc.id,
    name: plain(doc.name) || handle,
    handle,
    page: webPage(doc),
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
function plain(value: unknown, max = MAX_NAME_LENGTH): string {
  if (typeof value !== "string") return "";
  return [...value.replace(/(?!\u200d)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim()]
    .slice(0, max)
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

/**
 * The name keeps the forms apart, so that the token of one never fits the other.
 * The time is long enough to decide, or to write a reply; short enough to bound
 * a leak. A repeat of a reply is known for one hour, so not longer than that.
 */
const FORMS = {
  follow: { name: "dwk-remote-follow:v1", seconds: 900 },
  post: { name: "dwk-remote-post:v1", seconds: 3600 },
} as const;

async function formMac(
  form: keyof typeof FORMS,
  key: string,
  me: string,
  subject: string,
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
    encoder.encode(JSON.stringify([FORMS[form].name, me, subject, expires])),
  );
  return [...new Uint8Array(mac)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function signForm(
  form: keyof typeof FORMS,
  key: string,
  me: string,
  subject: string,
): Promise<string> {
  const expires = String(Math.floor(Date.now() / 1000) + FORMS[form].seconds);
  return `${expires}.${await formMac(form, key, me, subject, expires)}`;
}

async function verifyForm(
  form: keyof typeof FORMS,
  key: string,
  me: string,
  subject: string,
  token: string,
): Promise<boolean> {
  const [expires = "", mac = ""] = token.split(".");
  if (!subject || !(Number(expires) > Date.now() / 1000)) return false;
  const expected = await formMac(form, key, me, subject, expires);
  if (mac.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < mac.length; i++) {
    diff |= mac.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

// -- HTML --------------------------------------------------------------------

/**
 * Runs on the page that waits for an answer. Most servers answer in a second or
 * two, but a person can take days, so each wait is longer than the one before.
 * A page that nobody looks at does not ask.
 *
 * It changes the text and does not reload: a reload reads the account from the
 * other server again, and that can fail. "No longer waits" is all that the
 * state says when the follow is gone: refused, given up, or sent to the new
 * address of an account that moved.
 */
const WAIT_FOR_ANSWER = `
const answer = document.getElementById("answer");
const url = new URL(location.href);
url.searchParams.set("check", answer.dataset.account);
for (let wait = 1000; ; wait = Math.min(wait * 1.5, 3600000)) {
  await new Promise((done) => setTimeout(done, wait));
  while (document.hidden) {
    await new Promise((done) =>
      document.addEventListener("visibilitychange", done, { once: true }));
  }
  let state;
  try {
    const response = await fetch(url);
    if (!response.ok) continue;
    state = await response.json();
  } catch {
    continue;
  }
  if (state.following !== true && state.requested !== false) continue;
  document.title = state.following
    ? "You follow this account"
    : "The follow no longer waits";
  document.querySelector("h1").textContent = document.title;
  answer.textContent = answer.dataset.host + (state.following
    ? " accepted your follow."
    : " may have refused it, or did not answer. Reload this page to see the state now.");
  break;
}
`;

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

function page(
  status: number,
  title: string,
  body: string,
  /** A fixed script of ours. Without one, the page runs no script at all. */
  script?: string,
): Response {
  const nonce = crypto.randomUUID();
  return new Response(
    `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${title}</title></head>
<body>
<h1>${title}</h1>
${body}${script ? `\n<script type="module" nonce="${nonce}">${script}</script>` : ""}
</body>
</html>
`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": `default-src 'none'; ${
          script ? `script-src 'nonce-${nonce}'; connect-src 'self'; ` : ""
        }form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
        "x-content-type-options": "nosniff",
        // Not `no-referrer`: browsers then send `Origin: null` with the form,
        // which `isCrossSite` refuses.
        "referrer-policy": "same-origin",
      },
    },
  );
}
