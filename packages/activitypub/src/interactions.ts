/**
 * Backfeed seam: the replies, likes and boosts that currently stand on the
 * actor's own posts, read from its Durable Object through an internal-only
 * route (`__interactions`) that has no public front-door equivalent. A
 * composing site turns these into responses on the original posts (POSSE
 * backfeed) without polling a third party.
 *
 * The list is a snapshot: an `Undo` of a reaction or boost, or a `Delete` of a
 * reply, removes the interaction, so a consumer reconciles against it rather
 * than appending. Reply `content` is the peer's raw HTML; sanitize it before
 * display.
 *
 * @see spec/packages/activitypub.md
 */

import { INTERNAL_HEADERS, type ResolvedConfig } from "./config.js";
import { forwardedConfig } from "./handler.js";
import type { ActivityPubObject } from "./object.js";

/** Who interacted, from the actor cache when the profile has been fetched. */
export interface InteractionAuthor {
  /** The remote actor IRI. */
  readonly id: string;
  readonly name?: string;
  /** The actor's human-facing profile page. */
  readonly url?: string;
  /** The actor's avatar. */
  readonly icon?: string;
}

/** One reply, like (or emoji reaction) or boost of one of the actor's posts. */
export interface Interaction {
  /** The inbound activity's IRI; stable, so it can key the interaction. */
  readonly id: string;
  readonly type: "reply" | "like" | "repost";
  /** The actor's own object that was interacted with. */
  readonly object: string;
  /** That object's `url` (e.g. the original post it was syndicated from), when it has one. */
  readonly objectUrl?: string;
  readonly actor: InteractionAuthor;
  /** A link to the interaction: a reply's own page, else the activity IRI. */
  readonly url: string;
  /** A reply's raw HTML content (untrusted; sanitize before display). */
  readonly content?: string;
  /** ISO-8601: a reply's `published`, else the activity's, else when it arrived. */
  readonly published: string;
}

/** Options for {@link listInteractions}. */
export interface ListInteractionsOptions {
  /** The actor's resolved config (see `resolveConfig`), shared with `createActivityPub`. */
  readonly config: ResolvedConfig;
  /** The per-actor Durable Object namespace, e.g. `env.ACTOR`. */
  readonly actor: DurableObjectNamespace<ActivityPubObject>;
  /** Most recent interactions to return. Defaults to 500, at most 1000. */
  readonly limit?: number;
}

/**
 * List the interactions that currently stand on the actor's own public posts,
 * newest first. A site can publish the list: a reply that is not for the public
 * (followers-only, direct, no addressing, or edited to one of these) and a
 * followers-only boost are left out.
 */
export async function listInteractions(
  options: ListInteractionsOptions,
): Promise<Interaction[]> {
  const { config, actor } = options;
  const url = new URL(`${config.iris.id}/__interactions`);
  if (options.limit !== undefined) {
    url.searchParams.set("limit", String(Math.floor(options.limit)));
  }
  const headers = new Headers();
  headers.set(INTERNAL_HEADERS.config, JSON.stringify(forwardedConfig(config)));
  // A trusted in-process call: the DO serves the owner-only route.
  headers.set(INTERNAL_HEADERS.internal, "1");
  const response = await actor
    .get(actor.idFromName(config.iris.id))
    .fetch(new Request(url.toString(), { method: "GET", headers }));
  if (!response.ok) {
    throw new Error(
      `@dwk/activitypub: listInteractions failed: ${response.status}`,
    );
  }
  return ((await response.json()) as { items: Interaction[] }).items;
}
