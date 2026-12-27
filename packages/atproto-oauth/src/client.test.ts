import { verifyDpopProof } from "@dwk/dpop";
import { describe, expect, it } from "vitest";

import {
  createDpopProof,
  DEFAULT_DOH_URL,
  DEFAULT_PLC_DIRECTORY_URL,
  generateDpopKey,
  refreshGrant,
  revokeToken,
  signJwt,
  SignInError,
  type OauthClient,
} from "./client.js";

const NOW = Date.UTC(2027, 0, 1);
const SERVER = {
  issuer: "https://auth.example.net",
  tokenEndpoint: "https://auth.example.net/oauth/token",
  revocationEndpoint: "https://auth.example.net/oauth/revoke",
};

interface Sent {
  readonly url: string;
  readonly params: URLSearchParams;
  readonly proof: string;
}

/** A confidential client, and a server that gives these answers in turn. */
function setup(...answers: Response[]) {
  const sent: Sent[] = [];
  let assertions = 0;
  const silent = (): void => undefined;
  const client: OauthClient = {
    clientId: "https://site.example/client.json",
    redirectUri: "https://site.example/callback",
    scope: "atproto repo:com.example.record",
    plcDirectoryUrl: DEFAULT_PLC_DIRECTORY_URL,
    dohUrl: DEFAULT_DOH_URL,
    now: () => NOW,
    logger: { debug: silent, info: silent, warn: silent, error: silent },
    metrics: { count: silent, observe: silent },
    authenticate: async (issuer) => ({
      client_assertion: `${issuer}#${++assertions}`,
    }),
    fetch: async (url, init) => {
      sent.push({
        url: String(url),
        params: new URLSearchParams(init?.body as string),
        proof: new Headers(init?.headers).get("dpop") ?? "",
      });
      const answer = answers.shift();
      if (!answer) throw new TypeError("connection reset");
      return answer;
    },
  };
  return { client, sent };
}

const answer = (status: number, body: object, nonce = "n1"): Response =>
  Response.json(body, { status, headers: { "dpop-nonce": nonce } });

const decode = (part: string): Record<string, unknown> =>
  JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));

describe("refreshGrant", () => {
  it("authenticates the client, and again with the nonce of the server", async () => {
    const { client, sent } = setup(
      answer(400, { error: "use_dpop_nonce" }, "n2"),
      answer(200, { access_token: "new", refresh_token: "next" }, "n3"),
    );
    const key = await generateDpopKey();
    const grant = await refreshGrant(client, SERVER, {
      refreshToken: "old",
      dpop: { key, nonce: "n1" },
    });
    expect(grant).toMatchObject({
      accessToken: "new",
      nonce: "n3",
      body: { refresh_token: "next" },
    });
    expect(sent.map(({ params }) => Object.fromEntries(params))).toEqual(
      [1, 2].map((n) => ({
        client_id: client.clientId,
        // A new one for each attempt: a server accepts each only once.
        client_assertion: `${SERVER.issuer}#${n}`,
        grant_type: "refresh_token",
        refresh_token: "old",
      })),
    );
    for (const [i, expectedNonce] of ["n1", "n2"].entries()) {
      const result = await verifyDpopProof({
        proof: sent[i]!.proof,
        htm: "POST",
        htu: SERVER.tokenEndpoint,
        expectedNonce,
        now: NOW / 1000,
      });
      expect(result.valid).toBe(true);
    }
  });

  it("tells a token that has ended from a server with a problem", async () => {
    const refresh = async (...answers: Response[]): Promise<unknown> =>
      refreshGrant(setup(...answers).client, SERVER, {
        refreshToken: "old",
        dpop: { key: await generateDpopKey(), nonce: "n1" },
      });
    expect(await refresh(answer(400, { error: "invalid_grant" }))).toBe(
      "refused",
    );
    for (const answers of [
      [answer(400, { error: "invalid_client" })],
      [answer(503, {})],
      [],
    ]) {
      const error = await refresh(...answers).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SignInError);
      expect(error).toMatchObject({ code: "server_error" });
    }
  });
});

describe("revokeToken", () => {
  it("says whether the server accepted it, and never throws", async () => {
    const revoke = async (...answers: Response[]): Promise<boolean> =>
      revokeToken(setup(...answers).client, SERVER, "token", {
        key: await generateDpopKey(),
        nonce: "n1",
      });
    expect(await revoke(answer(200, {}))).toBe(true);
    expect(await revoke(answer(503, {}))).toBe(false);
    expect(await revoke()).toBe(false);
  });
});

describe("createDpopProof", () => {
  it("binds the proof to an access token", async () => {
    const url = "https://pds.example.net/xrpc/com.example.call";
    const proof = await createDpopProof(await generateDpopKey(), {
      method: "POST",
      url,
      nonce: "n1",
      now: NOW,
      accessToken: "access",
    });
    const input = { proof, htm: "POST", htu: url, now: NOW / 1000 };
    const { valid, jkt } = await verifyDpopProof({
      ...input,
      expectedNonce: "n1",
    });
    expect(valid).toBe(true);
    const bound = { ...input, expectedNonce: "n1", expectedJkt: jkt! };
    expect(
      (await verifyDpopProof({ ...bound, accessToken: "access" })).valid,
    ).toBe(true);
    expect(
      (await verifyDpopProof({ ...bound, accessToken: "other" })).valid,
    ).toBe(false);
  });
});

describe("signJwt", () => {
  it("signs a client assertion that the public key verifies", async () => {
    const key = await generateDpopKey();
    const jwt = await signJwt(
      key,
      { typ: "JWT", alg: "ES256", kid: "1" },
      { iss: "client", aud: SERVER.issuer },
    );
    const [header = "", claims = "", signature = ""] = jwt.split(".");
    expect(decode(header)).toEqual({ typ: "JWT", alg: "ES256", kid: "1" });
    expect(decode(claims)).toEqual({ iss: "client", aud: SERVER.issuer });
    const { kty, crv, x, y } = key;
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      await crypto.subtle.importKey(
        "jwk",
        { kty, crv, x, y },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      ),
      Uint8Array.from(
        atob(signature.replace(/-/g, "+").replace(/_/g, "/")),
        (c) => c.charCodeAt(0),
      ),
      new TextEncoder().encode(`${header}.${claims}`),
    );
    expect(verified).toBe(true);
  });
});
