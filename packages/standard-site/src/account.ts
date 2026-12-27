/**
 * The owner's account: how this site authenticates as an OAuth client, and
 * requests to the account's server with the access that the owner gave.
 *
 * @see https://atproto.com/specs/oauth
 */

import {
  createDpopProof,
  fetchText,
  parseJsonObject,
  randomToken,
  refreshGrant,
  revokeToken,
  signJwt,
  SignInError,
  verifyGrant,
  type FetchedText,
  type OauthClient,
  type TokenGrant,
} from "@dwk/atproto-oauth/client";

import type { ResolvedConfig } from "./config.js";
import type { Connection, StandardSiteStore } from "./store.js";

/** Refresh this long before the access token expires. */
const REFRESH_MARGIN_MS = 60_000;
/** For an answer without `expires_in`: the shortest lifetime the profile names. */
const DEFAULT_ACCESS_LIFETIME_SECONDS = 300;
const ASSERTION_LIFETIME_SECONDS = 60;

/** The confidential OAuth client that this site is. */
export function createClient(
  config: ResolvedConfig,
  store: StandardSiteStore,
): OauthClient {
  const { clientId } = config;
  return {
    clientId,
    redirectUri: config.redirectUri,
    scope: config.scope,
    plcDirectoryUrl: config.plcDirectoryUrl,
    dohUrl: config.dohUrl,
    fetch: config.fetch,
    now: config.now,
    logger: config.logger,
    metrics: config.metrics,
    // RFC 7523. Without it, the profile ends each connection after two weeks.
    async authenticate(issuer) {
      const { kid, key } = await store.clientKey(clientId);
      const now = Math.floor(config.now() / 1000);
      return {
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: await signJwt(
          key,
          { typ: "JWT", alg: "ES256", kid },
          {
            iss: clientId,
            sub: clientId,
            aud: issuer,
            jti: randomToken(),
            iat: now,
            exp: now + ASSERTION_LIFETIME_SECONDS,
          },
        ),
      };
    },
  };
}

/** The tokens of a grant that {@link verifyGrant} accepted. */
export function grantTokens(
  grant: TokenGrant,
  now: number,
  previousRefreshToken?: string,
): Pick<
  Connection,
  "accessToken" | "accessExpiresAt" | "refreshToken" | "dpopNonce"
> {
  const { refresh_token, expires_in } = grant.body;
  const refreshToken =
    typeof refresh_token === "string" && refresh_token !== ""
      ? refresh_token
      : previousRefreshToken;
  if (refreshToken === undefined || grant.accessToken === null) {
    throw new SignInError("verification_failed", "refresh_token_missing");
  }
  const lifetime =
    typeof expires_in === "number" && expires_in > 0
      ? expires_in
      : DEFAULT_ACCESS_LIFETIME_SECONDS;
  return {
    accessToken: grant.accessToken,
    accessExpiresAt: now + lifetime * 1000,
    refreshToken,
    dpopNonce: grant.nonce,
  };
}

/** End the access at the server too. Gives whether the server confirmed it. */
export async function revokeAccess(
  client: OauthClient,
  connection: Connection,
): Promise<boolean> {
  const { issuer, revocationEndpoint, refreshToken } = connection;
  return revocationEndpoint === null
    ? false
    : revokeToken(client, { issuer, revocationEndpoint }, refreshToken, {
        key: connection.dpopKey,
        nonce: connection.dpopNonce,
      });
}

/** Why a request to the account failed. */
export type AccountErrorReason =
  /** The server ended the access. */
  | "access_lost"
  /** The access does not cover this request. */
  | "access_insufficient"
  /** The server does not accept this record. Others can still work. */
  | "record_refused"
  | "rate_limited"
  | "server_unavailable"
  /** The owner disconnected or connected again during the run. */
  | "connection_replaced";

export class AccountError extends Error {
  readonly reason: AccountErrorReason;
  constructor(reason: AccountErrorReason, options?: ErrorOptions) {
    super(reason, options);
    this.name = "AccountError";
    this.reason = reason;
  }
}

/** One procedure call: a JSON body, or bytes with their type. */
interface Call {
  readonly nsid: string;
  readonly body: string | Uint8Array;
  readonly contentType: string;
}

/** Requests to the owner's repository. One instance per run. */
export class Account {
  readonly #client: OauthClient;
  readonly #did: string;
  readonly #save: (connection: Connection) => Promise<boolean>;
  #connection: Connection;
  /** Of the account's server. The authorization server has its own. */
  #nonce: string | null = null;

  constructor(options: {
    readonly client: OauthClient;
    readonly did: string;
    readonly connection: Connection;
    /** Store refreshed tokens; `false` when this run may not use them. */
    readonly save: (connection: Connection) => Promise<boolean>;
  }) {
    this.#client = options.client;
    this.#did = options.did;
    this.#connection = options.connection;
    this.#save = options.save;
  }

  /** Create or replace a record. */
  async putRecord(
    collection: string,
    rkey: string,
    record: object,
  ): Promise<void> {
    await this.#json("com.atproto.repo.putRecord", {
      repo: this.#did,
      collection,
      rkey,
      record,
    });
  }

  /** Delete a record. One that is not there is no error. */
  async deleteRecord(collection: string, rkey: string): Promise<void> {
    await this.#json("com.atproto.repo.deleteRecord", {
      repo: this.#did,
      collection,
      rkey,
    });
  }

  /** Upload an image. Gives the reference for a record. */
  async uploadBlob(bytes: Uint8Array, contentType: string): Promise<unknown> {
    const answer = await this.#call({
      nsid: "com.atproto.repo.uploadBlob",
      body: bytes,
      contentType,
    });
    const blob = parseJsonObject(answer.text)?.blob;
    if (typeof blob !== "object" || blob === null) {
      throw new AccountError("server_unavailable");
    }
    return blob;
  }

  #json(nsid: string, body: object): Promise<FetchedText> {
    return this.#call({
      nsid,
      body: JSON.stringify(body),
      contentType: "application/json",
    });
  }

  async #call(call: Call): Promise<FetchedText> {
    const { accessExpiresAt } = this.#connection;
    let refreshed = false;
    if (accessExpiresAt - REFRESH_MARGIN_MS <= this.#client.now()) {
      await this.#refresh();
      refreshed = true;
    }
    let renewedNonce = false;
    for (;;) {
      const { response, usedNonce } = await this.#send(call);
      const { status } = response;
      if (status >= 200 && status < 300) return response;
      if (status === 401) {
        // The first request of a run has no nonce, and each one gets old.
        if (!renewedNonce && this.#nonce !== usedNonce) {
          renewedNonce = true;
          continue;
        }
        if (!refreshed) {
          await this.#refresh();
          refreshed = true;
          renewedNonce = false;
          continue;
        }
      }
      throw new AccountError(
        status === 401 || status === 403
          ? "access_insufficient"
          : status === 429
            ? "rate_limited"
            : status === 400 || status === 413
              ? "record_refused"
              : "server_unavailable",
      );
    }
  }

  async #send(
    call: Call,
  ): Promise<{ response: FetchedText; usedNonce: string | null }> {
    const { pds, dpopKey, accessToken } = this.#connection;
    const url = `${pds}/xrpc/${call.nsid}`;
    const usedNonce = this.#nonce;
    let response: FetchedText;
    try {
      response = await fetchText(this.#client, url, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": call.contentType,
          authorization: `DPoP ${accessToken}`,
          dpop: await createDpopProof(dpopKey, {
            method: "POST",
            url,
            nonce: usedNonce,
            now: this.#client.now(),
            accessToken,
          }),
        },
        body: call.body,
      });
    } catch (cause) {
      throw new AccountError("server_unavailable", { cause });
    }
    this.#nonce = response.headers.get("dpop-nonce") ?? usedNonce;
    return { response, usedNonce };
  }

  async #refresh(): Promise<void> {
    const { refreshToken, dpopKey, dpopNonce } = this.#connection;
    let grant: TokenGrant | "refused" | undefined;
    try {
      grant = await refreshGrant(this.#client, this.#connection, {
        refreshToken,
        dpop: { key: dpopKey, nonce: dpopNonce },
      });
      if (grant !== "refused") verifyGrant(grant, this.#did);
    } catch (cause) {
      // Tokens that this site does not use must not stay valid.
      const token =
        grant === undefined || grant === "refused"
          ? undefined
          : (grant.body.refresh_token ?? grant.accessToken);
      if (typeof token === "string") {
        await revokeAccess(this.#client, {
          ...this.#connection,
          refreshToken: token,
        });
      }
      throw new AccountError(
        cause instanceof SignInError && cause.code === "verification_failed"
          ? "access_lost"
          : "server_unavailable",
        { cause },
      );
    }
    if (grant === "refused") throw new AccountError("access_lost");
    this.#connection = {
      ...this.#connection,
      ...grantTokens(grant, this.#client.now(), refreshToken),
    };
    // Before the first use: the old refresh token does not work any more.
    if (!(await this.#save(this.#connection))) {
      // Nothing else knows these tokens, so nothing else can end them.
      await revokeAccess(this.#client, this.#connection);
      throw new AccountError("connection_replaced");
    }
  }
}
