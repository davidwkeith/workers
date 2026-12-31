/**
 * The apps that the owner approved, and the end of that access. An app ends its
 * own access at `/oauth/revoke`, for which it needs its token. The owner has no
 * token, for example after the loss of a phone, so a deployment calls this from a
 * page that only the owner can open.
 *
 * @see spec/packages/mastodon-api.md § Token model
 */

import type { MastodonApiEnv } from "./config.js";
import { createMastodonStore } from "./store.js";
import type { BackendStreams } from "./streaming.js";

/** An app that can use the account now. */
export interface ApprovedApp {
  readonly clientId: string;
  /** What the app calls itself. It is text from the app: escape it. */
  readonly name: string;
  /** Its website, an `http:` or `https:` URL, or `null`. */
  readonly website: string | null;
  /** The scopes of all its approvals together. */
  readonly scopes: readonly string[];
  /** The last approval, in seconds since the epoch. */
  readonly approvedAt: number;
}

export interface AppAccess {
  /** The approved apps, the last approval first. */
  list(): Promise<readonly ApprovedApp[]>;
  /**
   * End the access of an app on every device: its tokens, its codes, its push
   * subscriptions and its live connections. An unknown id changes nothing.
   */
  revoke(clientId: string): Promise<void>;
}

/** Whether a value from the app is a URL that a page can link to. */
function isWebUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    URL.canParse(value) &&
    /^https?:$/.test(new URL(value).protocol)
  );
}

/** Fails when the `AUTH_DB` binding is missing. */
export function createAppAccess(
  env: MastodonApiEnv,
  /** The `streams` of the backend, to close the connections of the app. */
  { streams }: { readonly streams?: BackendStreams } = {},
): AppAccess {
  const store = createMastodonStore(env);
  return {
    async list() {
      const approvals = await store.listApprovals();
      const apps = new Map<string, ApprovedApp>();
      for (const { clientId, metadata, scope, createdAt } of approvals) {
        const { client_name: name, client_uri: website } = metadata;
        const app = apps.get(clientId);
        apps.set(clientId, {
          clientId,
          name: typeof name === "string" ? name : clientId,
          website: isWebUrl(website) ? website : null,
          scopes: [
            ...new Set([
              ...(app?.scopes ?? []),
              ...scope.split(/\s+/).filter(Boolean),
            ]),
          ],
          // The newest approval comes first.
          approvedAt: app?.approvedAt ?? createdAt,
        });
      }
      return [...apps.values()];
    },

    async revoke(clientId) {
      const tokenHashes = await store.revokeApp(clientId);
      // The tokens are revoked also when this fails: they get no more events.
      await Promise.allSettled(
        tokenHashes.map((tokenHash) => streams?.close(tokenHash)),
      );
    },
  };
}
