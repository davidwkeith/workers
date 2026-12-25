/**
 * The lists of accounts in the {@link MastodonBackend} that `mastodon-api.ts`
 * builds: a thin layer over `__client/lists` and `__client/list_members`.
 *
 * @see spec/packages/activitypub.md § Lists of accounts
 */

import type {
  BackendActorProfile,
  BackendCursorPage,
  BackendEntry,
  BackendList,
  BackendListedAccount,
  BackendLists,
  BackendPage,
  BackendPageQuery,
  BackendRefusal,
} from "@dwk/mastodon-api";

/** What `mastodon-api.ts` has for its own routes. */
export interface ListTransport {
  /** Send to `__client/<route>`; a `body` makes it a write. */
  readonly call: (
    route: string,
    params: Readonly<Record<string, string>>,
    write?: {
      readonly method: "POST" | "PUT" | "DELETE";
      readonly body?: unknown;
    },
  ) => Promise<Response>;
  readonly members: (
    list: string,
    query: BackendPageQuery,
    render: (profile: BackendActorProfile) => BackendListedAccount,
  ) => Promise<BackendCursorPage<BackendListedAccount>>;
  readonly timeline: (
    list: string,
    query: BackendPageQuery,
  ) => Promise<BackendPage<BackendEntry>>;
}

/** Why the actor refused, or `null` when it did not. */
async function refusal(response: Response): Promise<BackendRefusal | null> {
  const { status } = response;
  if (response.ok) return null;
  const message = await response.text();
  if (status === 404 || status === 422) return { refused: status, message };
  throw new Error(`a change to a list failed (${status}): ${message}`);
}

export function createLists({
  call,
  members,
  timeline,
}: ListTransport): BackendLists {
  const read = async (
    params: Readonly<Record<string, string>>,
  ): Promise<readonly BackendList[]> => {
    const response = await call("lists", params);
    if (!response.ok) {
      throw new Error(`__client/lists failed (${response.status})`);
    }
    return ((await response.json()) as { items: BackendList[] }).items;
  };
  const write = async (
    route: string,
    params: Readonly<Record<string, string>>,
    method: "POST" | "PUT" | "DELETE",
    body?: unknown,
  ): Promise<BackendRefusal | Response> => {
    const response = await call(route, params, { method, body });
    return (await refusal(response)) ?? response;
  };

  return {
    all: (member) => read(member === undefined ? {} : { member }),
    get: async (id) =>
      /^\d{1,15}$/.test(id) ? ((await read({ id }))[0] ?? null) : null,

    async create(settings) {
      const answer = await write("lists", {}, "POST", settings);
      return "refused" in answer
        ? answer
        : ((await answer.json()) as BackendList);
    },

    async update(id, change) {
      const answer = await write("lists", { id }, "PUT", change);
      return "refused" in answer
        ? null
        : ((await answer.json()) as BackendList);
    },

    async delete(id) {
      await write("lists", { id }, "DELETE");
    },

    members: (id, query) => members(id, query, (profile) => ({ profile })),

    async add(id, actors) {
      const answer = await write("list_members", { id }, "POST", actors);
      return "refused" in answer ? answer : null;
    },

    async remove(id, actors) {
      await write("list_members", { id }, "DELETE", actors);
    },

    timeline,
  };
}
