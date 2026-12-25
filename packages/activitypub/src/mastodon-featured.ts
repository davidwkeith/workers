/**
 * The featured accounts and hashtags in the {@link MastodonBackend} that
 * `mastodon-api.ts` builds: a thin layer over `__client/featured_accounts` and
 * `__client/featured_tags`.
 *
 * @see spec/packages/activitypub.md § Featured accounts and hashtags
 */

import type {
  BackendActorProfile,
  BackendCursorPage,
  BackendFeatured,
  BackendFeaturedHashtag,
  BackendHashtag,
  BackendPageQuery,
  BackendRelationship,
} from "@dwk/mastodon-api";

/** What `mastodon-api.ts` has for its own routes. */
export interface FeaturedTransport {
  /** Send to `__client/<route>`; a `method` makes it a write. */
  readonly call: (
    route: string,
    params: Readonly<Record<string, string>>,
    write?: { readonly method: "POST" | "DELETE" },
  ) => Promise<Response>;
  readonly accounts: (
    query: BackendPageQuery,
  ) => Promise<BackendCursorPage<BackendActorProfile>>;
}

export function createFeatured({
  call,
  accounts,
}: FeaturedTransport): BackendFeatured {
  /** `null` for an answer with the status `refused`. */
  const ask = async <T>(
    refused: number | null,
    ...request: Parameters<FeaturedTransport["call"]>
  ): Promise<T | null> => {
    const response = await call(...request);
    if (response.ok) return (await response.json()) as T;
    await response.body?.cancel();
    if (response.status === refused) return null;
    throw new Error(`__client/${request[0]} failed (${response.status})`);
  };
  const tags = async <T>(params: Readonly<Record<string, string>>) =>
    (await ask<{ items: readonly T[] }>(null, "featured_tags", params))!.items;

  return {
    accounts,

    setAccount: (actor, featured) =>
      ask<BackendRelationship>(
        422,
        "featured_accounts",
        { actor },
        { method: featured ? "POST" : "DELETE" },
      ),

    hashtags: () => tags<BackendFeaturedHashtag>({}),

    addHashtag: async (name) =>
      (await ask<BackendFeaturedHashtag>(
        422,
        "featured_tags",
        { name },
        { method: "POST" },
      )) ?? {
        refused: 422,
        message:
          "Validation failed: You have already featured the maximum number of hashtags",
      },

    removeHashtag: async (hashtag) =>
      (await ask(404, "featured_tags", hashtag, { method: "DELETE" })) !== null,

    suggestedHashtags: () => tags<BackendHashtag>({ suggested: "1" }),
  };
}
