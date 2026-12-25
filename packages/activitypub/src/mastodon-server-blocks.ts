/**
 * The blocked servers in the {@link MastodonBackend} that `mastodon-api.ts`
 * builds: a thin layer over `__client/server_blocks`.
 *
 * @see spec/packages/activitypub.md § Blocked servers
 */

import type {
  BackendCursorPage,
  BackendPageQuery,
  BackendServerBlocks,
} from "@dwk/mastodon-api";

/** What `mastodon-api.ts` has for its own routes. */
export interface ServerBlockTransport {
  readonly list: (
    query: BackendPageQuery,
  ) => Promise<BackendCursorPage<string>>;
  /** Send a write for this server to `__client/server_blocks`. */
  readonly write: (
    host: string,
    method: "POST" | "DELETE",
  ) => Promise<Response>;
}

export function createServerBlocks({
  list,
  write,
}: ServerBlockTransport): BackendServerBlocks {
  const send = async (host: string, method: "POST" | "DELETE") => {
    const response = await write(host, method);
    if (response.ok) return null;
    const message = await response.text();
    if (response.status === 422) return { refused: 422 as const, message };
    throw new Error(`__client/server_blocks failed (${response.status})`);
  };
  return {
    list,
    block: (host) => send(host, "POST"),
    async unblock(host) {
      await send(host, "DELETE");
    },
  };
}
