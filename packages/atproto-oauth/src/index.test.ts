import {
  createExecutionContext,
  env as testEnv,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import {
  AtprotoOauthLogEvent,
  createAtprotoOauth,
  createAtprotoSessionReader,
  isSameOriginRequest,
  type AtprotoOauthConfig,
  type AtprotoOauthEnv,
  type AtprotoOauthHandler,
  type AtprotoSession,
} from "./index.js";
import {
  ALICE,
  didDocument,
  ISSUER,
  MALLORY,
  PDS,
  TestNetwork,
} from "./test-network.js";

const env = testEnv as unknown as AtprotoOauthEnv;
const SITE = "https://site.example";

/** A browser that keeps cookies, a site, and the network around them. */
class Fixture {
  clock = Date.UTC(2027, 0, 1);
  readonly events: { event: string; fields?: Record<string, unknown> }[] = [];
  readonly cookies = new Map<string, string>();
  readonly network: TestNetwork;
  readonly handler: AtprotoOauthHandler;
  readonly origin: string;

  constructor(config: Partial<AtprotoOauthConfig> = {}) {
    const log = (event: string, fields?: Record<string, unknown>): void => {
      this.events.push({ event, ...(fields ? { fields } : {}) });
    };
    this.origin = config.baseUrl ?? SITE;
    const now = (): number => this.clock;
    this.network = new TestNetwork(async (clientId) => {
      const url = new URL(clientId);
      if (url.origin === "http://localhost") {
        return {
          client_id: clientId,
          redirect_uris: url.searchParams.getAll("redirect_uri"),
          scope: url.searchParams.get("scope"),
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          dpop_bound_access_tokens: true,
        };
      }
      const response = await this.handler(
        new Request(clientId),
        env,
        createExecutionContext(),
      );
      return (await response.json()) as Record<string, unknown>;
    }, now);
    this.handler = createAtprotoOauth({
      baseUrl: SITE,
      fetch: this.network.fetch,
      now,
      logger: { debug: log, info: log, warn: log, error: log },
      ...config,
    });
  }

  async send(
    url: string,
    init: RequestInit & { headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const ctx = createExecutionContext();
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const response = await this.handler(
      new Request(new URL(url, this.origin), {
        ...init,
        headers: { ...(cookie ? { cookie } : {}), ...init.headers },
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    for (const header of response.headers.getSetCookie()) {
      const [pair = ""] = header.split(";");
      const [name = "", value = ""] = pair.split("=");
      if (/Max-Age=0/.test(header)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  /** Submit a form of the site itself. */
  post(
    path: string,
    fields: Record<string, string>,
    headers: Record<string, string> = { origin: this.origin },
  ): Promise<Response> {
    return this.send(path, {
      method: "POST",
      headers,
      body: new URLSearchParams(fields),
    });
  }

  login(handle = "alice.com", returnTo = "/guestbook"): Promise<Response> {
    return this.post("/atproto/login", { handle, return_to: returnTo });
  }

  /** Start a sign-in and give the address the browser goes to next. */
  async start(handle?: string, returnTo?: string): Promise<string> {
    const response = await this.login(handle, returnTo);
    expect(response.status, response.headers.get("location") ?? "").toBe(200);
    const url = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(
      await response.text(),
    )?.[1];
    return url!.replaceAll("&amp;", "&");
  }

  async session(): Promise<AtprotoSession | null> {
    const response = await this.send("/atproto/session");
    expect(response.headers.get("cache-control")).toBe("no-store");
    return ((await response.json()) as { session: AtprotoSession | null })
      .session;
  }

  reasons(event: string): unknown[] {
    return this.events
      .filter((entry) => entry.event === event)
      .map((entry) => entry.fields?.reason);
  }
}

let f: Fixture;
beforeEach(() => {
  f = new Fixture();
});

const errorOf = (response: Response): string | null =>
  new URL(response.headers.get("location")!).searchParams.get("atproto_error");

describe("sign-in", () => {
  it("signs a visitor in with a handle and reports the verified account", async () => {
    const callback = f.network.approve(await f.start());
    const response = await f.send(callback.href);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${SITE}/guestbook`);
    expect(await f.session()).toEqual({
      did: ALICE,
      handle: "alice.com",
      expiresAt: f.clock / 1000 + 14 * 24 * 3600,
    });
  });

  it("gives other handlers the visitor through the session reader", async () => {
    await f.send(f.network.approve(await f.start()).href);
    const read = createAtprotoSessionReader({
      baseUrl: SITE,
      now: () => f.clock,
    });
    const cookie = `other=1; __Host-atproto-session=${f.cookies.get("__Host-atproto-session")}`;
    const visitor = await read(
      new Request(`${SITE}/comments`, { headers: { cookie } }),
      env,
    );
    expect(visitor?.did).toBe(ALICE);
    expect(await read(new Request(`${SITE}/comments`), env)).toBeNull();
  });

  it("keeps no access to the account: the token is revoked", async () => {
    await f.send(f.network.approve(await f.start()).href);
    expect(f.network.revoked).toEqual([`token-for-${ALICE}`]);
    const rows = await env.AUTH_DB.prepare(
      "SELECT * FROM atproto_oauth_sessions",
    ).all();
    expect(JSON.stringify(rows.results)).not.toContain("token-for-");
  });

  it("completes when the server cannot revoke the token", async () => {
    f.network.overrides.set(
      `${ISSUER}/oauth/revoke`,
      () => new Response("", { status: 500 }),
    );
    await f.send(f.network.approve(await f.start()).href);
    expect((await f.session())?.did).toBe(ALICE);
    expect(f.reasons(AtprotoOauthLogEvent.RevocationFailed)).toHaveLength(1);
  });

  it("continues when the server's nonce changes during the approval", async () => {
    const callback = f.network.approve(await f.start());
    f.network.rotateNonce();
    await f.send(callback.href);
    expect((await f.session())?.did).toBe(ALICE);
    expect(f.network.count(`${ISSUER}/oauth/token`)).toBe(2);
  });

  it("stops after one more try when the server never accepts a nonce", async () => {
    f.network.overrides.set(`${ISSUER}/oauth/par`, () =>
      Response.json(
        { error: "use_dpop_nonce" },
        { status: 400, headers: { "dpop-nonce": "again" } },
      ),
    );
    expect(errorOf(await f.login())).toBe("server_error");
    expect(f.network.count(`${ISSUER}/oauth/par`)).toBe(2);
  });

  it("lets two tabs sign in at the same time", async () => {
    const first = f.network.approve(await f.start("alice.com", "/one"));
    const second = f.network.approve(await f.start("alice.com", "/two"));
    expect((await f.send(first.href)).headers.get("location")).toBe(
      `${SITE}/one`,
    );
    expect((await f.send(second.href)).headers.get("location")).toBe(
      `${SITE}/two`,
    );
  });

  it("sends the browser on with a page that the site's form-action policy cannot block", async () => {
    const response = await f.login();
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("escapes the server's address on that page", async () => {
    f.network.serverMetadata.authorization_endpoint = `${ISSUER}/a'><script>alert(1)</script>?x="y"`;
    const page = await (await f.login()).text();
    expect(page).not.toContain("<script>");
    expect(page).not.toContain("'>");
  });

  it("works on a loopback address in local development", async () => {
    f = new Fixture({ baseUrl: "http://127.0.0.1:8787" });
    const callback = f.network.approve(await f.start());
    expect(callback.origin).toBe("http://127.0.0.1:8787");
    const response = await f.send(callback.href);
    expect(response.headers.get("set-cookie")).not.toContain("Secure");
    expect((await f.session())?.did).toBe(ALICE);
  });
});

describe("the authorization response", () => {
  it("refuses another account than the one that was asked for", async () => {
    // Mallory's own server says that Mallory is Alice, or Alice's server lets
    // another account approve: `sub` decides, and nobody is signed in.
    const callback = f.network.approve(await f.start(), MALLORY);
    const response = await f.send(callback.href);
    expect(errorOf(response)).toBe("verification_failed");
    expect(f.reasons(AtprotoOauthLogEvent.CallbackRejected)).toEqual([
      "sub_mismatch",
    ]);
    expect(await f.session()).toBeNull();
    // The token of the wrong account goes back too.
    expect(f.network.revoked).toEqual([`token-for-${MALLORY}`]);
  });

  it("refuses a callback in a browser that did not start the sign-in", async () => {
    const callback = f.network.approve(await f.start());
    const victim = new Fixture();
    const response = await victim.send(callback.href);
    expect(response.status).toBe(400);
    expect(await victim.session()).toBeNull();
    // The other browser could not use up the visitor's own sign-in either.
    expect((await f.send(callback.href)).status).toBe(303);
  });

  it("refuses a callback when the browser has another sign-in in progress", async () => {
    const callback = f.network.approve(await f.start());
    const victim = new Fixture();
    await victim.start();
    expect((await victim.send(callback.href)).status).toBe(400);
  });

  it("accepts each callback only once", async () => {
    const callback = f.network.approve(await f.start());
    const [one, two] = await Promise.all([
      f.send(callback.href),
      f.send(callback.href),
    ]);
    expect([one.status, two.status].sort()).toEqual([303, 400]);
    expect((await f.send(callback.href)).status).toBe(400);
  });

  it("refuses a callback after ten minutes", async () => {
    const callback = f.network.approve(await f.start());
    f.clock += 600_000;
    expect((await f.send(callback.href)).status).toBe(400);
    expect(f.reasons(AtprotoOauthLogEvent.CallbackRejected)).toEqual([
      "state_invalid",
    ]);
  });

  it.each([
    ["a different issuer", "https://evil.example.net"],
    ["the issuer with a slash", `${ISSUER}/`],
    ["no issuer", null],
  ])("refuses %s before it uses the code", async (_name, iss) => {
    const callback = f.network.approve(await f.start());
    if (iss === null) callback.searchParams.delete("iss");
    else callback.searchParams.set("iss", iss);
    expect(errorOf(await f.send(callback.href))).toBe("verification_failed");
    expect(f.network.count(`${ISSUER}/oauth/token`)).toBe(0);
    expect(await f.session()).toBeNull();
  });

  it("tells a refusal by the visitor from a server error", async () => {
    for (const [error, code] of [
      ["access_denied", "access_denied"],
      ["temporarily_unavailable", "server_error"],
    ] as const) {
      const callback = f.network.approve(await f.start());
      callback.searchParams.delete("code");
      callback.searchParams.set("error", error);
      const response = await f.send(callback.href);
      expect(errorOf(response)).toBe(code);
      expect(new URL(response.headers.get("location")!).pathname).toBe(
        "/guestbook",
      );
    }
    expect(await f.session()).toBeNull();
  });

  it("refuses a wrong or missing code", async () => {
    for (const code of ["wrong", ""]) {
      const callback = f.network.approve(await f.start());
      callback.searchParams.set("code", code);
      expect(errorOf(await f.send(callback.href))).toBe("verification_failed");
    }
    expect(await f.session()).toBeNull();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["no scope", { scope: undefined }, "scope_missing"],
    ["another scope", { scope: "atproto-like" }, "scope_missing"],
    ["no sub", { sub: undefined }, "token_invalid"],
    ["a sub that is not a DID", { sub: "alice.com" }, "token_invalid"],
    ["a Bearer token", { token_type: "Bearer" }, "token_invalid"],
    ["no token", { access_token: "" }, "token_invalid"],
  ])("refuses a token response with %s", async (_name, change, reason) => {
    f.network.tokenResponse = change;
    const callback = f.network.approve(await f.start());
    expect(errorOf(await f.send(callback.href))).toBe("verification_failed");
    expect(f.reasons(AtprotoOauthLogEvent.CallbackRejected)).toEqual([reason]);
    expect(await f.session()).toBeNull();
    // The server issued a token, so it goes back.
    expect(f.network.revoked).toEqual(
      change.access_token === "" ? [] : [`token-for-${ALICE}`],
    );
  });

  it("refuses a token response without a DPoP nonce", async () => {
    const callback = f.network.approve(await f.start());
    f.network.overrides.set(`${ISSUER}/oauth/token`, () =>
      Response.json({
        access_token: "t",
        token_type: "DPoP",
        scope: "atproto",
        sub: ALICE,
      }),
    );
    expect(errorOf(await f.send(callback.href))).toBe("verification_failed");
    expect(await f.session()).toBeNull();
  });

  it("reports an unreachable token endpoint", async () => {
    const callback = f.network.approve(await f.start());
    f.network.overrides.set(`${ISSUER}/oauth/token`, () => {
      throw new TypeError("connection reset");
    });
    expect(errorOf(await f.send(callback.href))).toBe("server_error");
  });
});

describe("the account", () => {
  it("accepts how people type a handle", async () => {
    for (const typed of ["@alice.com", " Alice.COM ", "\u202a@alice.com\u202c"])
      await f.start(typed);
    expect(f.events.at(-1)?.event).toBe(AtprotoOauthLogEvent.LoginStarted);
  });

  it.each([
    "",
    "alice",
    "alice.com/../x",
    "alice.local",
    "alice.test",
    "127.0.0.1",
    "localhost:8080",
    "https://alice.com",
    "did:key:z6Mk",
    "did:web:alice.com:path",
    "did:web:localhost%3A8080",
    "did:plc:short",
  ])("refuses %j without a request", async (typed) => {
    expect(errorOf(await f.login(typed))).toBe("invalid_handle");
    expect(f.network.requests).toEqual([]);
  });

  it("resolves a handle over HTTPS when DNS has no record", async () => {
    f.network.txt.clear();
    f.network.wellKnown.set("alice.com", `${ALICE}\n`);
    await f.send(f.network.approve(await f.start()).href);
    expect((await f.session())?.handle).toBe("alice.com");
  });

  it("resolves a handle over HTTPS when the DNS resolver fails", async () => {
    f.network.overrides.set("https://cloudflare-dns.com/dns-query", () => {
      throw new TypeError("unreachable");
    });
    f.network.wellKnown.set("alice.com", ALICE);
    await f.start();
  });

  it("does not wait for a slow website when DNS has the answer", async () => {
    f.network.overrides.set(
      "https://alice.com/.well-known/atproto-did",
      () => new Promise<Response>(() => {}),
    );
    await f.start();
  });

  it("gives up on a server that stops in the middle of an answer", async () => {
    f.network.txt.clear();
    let cancelled = false;
    f.network.overrides.set(
      "https://alice.com/.well-known/atproto-did",
      () =>
        new Response(
          new ReadableStream({
            start: (controller) =>
              controller.enqueue(new TextEncoder().encode("d")),
            cancel: () => {
              cancelled = true;
            },
          }),
        ),
    );
    expect(errorOf(await f.login())).toBe("handle_not_found");
    expect(cancelled).toBe(true);
  }, 8_000);

  it("prefers DNS, reads split strings, and ignores other records", async () => {
    f.network.txt.set("alice.com", [
      `"v=spf1 -all"`,
      `"did=${ALICE.slice(0, 12)}" "${ALICE.slice(12)}"`,
    ]);
    f.network.wellKnown.set("alice.com", MALLORY);
    await f.send(f.network.approve(await f.start()).href);
    expect((await f.session())?.did).toBe(ALICE);
  });

  it("refuses a handle with two different DNS records", async () => {
    f.network.txt.set("alice.com", [`"did=${ALICE}"`, `"did=${MALLORY}"`]);
    f.network.wellKnown.set("alice.com", ALICE);
    expect(errorOf(await f.login())).toBe("handle_not_found");
  });

  it("refuses a handle that the account does not claim", async () => {
    // Mallory points a domain at Alice's account.
    f.network.txt.set("mallory.com", [`"did=${ALICE}"`]);
    expect(errorOf(await f.login("mallory.com"))).toBe("handle_not_found");
    expect(f.reasons(AtprotoOauthLogEvent.LoginRejected)).toEqual([
      "handle_not_claimed",
    ]);
  });

  it("counts only the first handle of a DID document", async () => {
    f.network.documents.set(ALICE, {
      ...didDocument(ALICE, "first.com"),
      alsoKnownAs: ["https://x.com", "at://first.com", "at://alice.com"],
    });
    expect(errorOf(await f.login())).toBe("handle_not_found");
  });

  it("refuses an unknown handle and an unknown DID", async () => {
    expect(errorOf(await f.login("nobody.com"))).toBe("handle_not_found");
    expect(errorOf(await f.login(MALLORY))).toBe("handle_not_found");
  });

  it("refuses a DID document of another account", async () => {
    f.network.documents.set(ALICE, didDocument(MALLORY, "alice.com"));
    expect(errorOf(await f.login())).toBe("handle_not_found");
  });

  it("signs in with a DID, and gives the handle only when it verifies", async () => {
    await f.send(f.network.approve(await f.start(ALICE)).href);
    expect((await f.session())?.handle).toBe("alice.com");

    f.network.txt.clear();
    await f.send(f.network.approve(await f.start(ALICE)).href);
    expect(await f.session()).toMatchObject({ did: ALICE, handle: null });
  });

  it("signs in a did:web account", async () => {
    const did = "did:web:bob.com";
    f.network.txt.set("bob.com", [`"did=${did}"`]);
    f.network.documents.set(did, didDocument(did, "bob.com", `${PDS}/`));
    await f.send(f.network.approve(await f.start("bob.com"), did).href);
    expect((await f.session())?.did).toBe(did);
  });
});

describe("the account's server", () => {
  it.each([
    "http://pds.example.net",
    "https://127.0.0.1",
    "https://169.254.169.254",
    "https://pds.internal",
    "https://user:pw@pds.example.net",
    "https://pds.example.net/path",
    "not a url",
  ])("does not contact the PDS address %j", async (address) => {
    f.network.documents.set(ALICE, didDocument(ALICE, "alice.com", address));
    expect(errorOf(await f.login())).toBe("server_error");
    expect(
      f.network.requests.filter((r) => r.url.includes("oauth-protected")),
    ).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["none", []],
    ["two", [ISSUER, "https://other.example.net"]],
    ["one with a path", [`${ISSUER}/x`]],
    ["one with a default port", [`${ISSUER}:443`]],
    ["one over http", ["http://auth.example.net"]],
    ["one that is not a string", [{}]],
  ])(
    "refuses resource metadata with servers: %s",
    async (_name, authorization_servers) => {
      f.network.resourceMetadata = { authorization_servers };
      expect(errorOf(await f.login())).toBe("server_error");
    },
  );

  it.each<[string, Record<string, unknown>]>([
    ["another issuer", { issuer: "https://evil.example.net" }],
    ["no PAR", { require_pushed_authorization_requests: false }],
    ["no iss", { authorization_response_iss_parameter_supported: undefined }],
    ["no client documents", { client_id_metadata_document_supported: false }],
    ["no atproto scope", { scopes_supported: ["openid"] }],
    ["only plain PKCE", { code_challenge_methods_supported: ["plain"] }],
    ["no ES256", { dpop_signing_alg_values_supported: ["RS256"] }],
    [
      "no public clients",
      { token_endpoint_auth_methods_supported: ["private_key_jwt"] },
    ],
    ["an http endpoint", { token_endpoint: "http://auth.example.net/token" }],
    ["a script endpoint", { authorization_endpoint: "javascript:alert(1)" }],
  ])("refuses server metadata with %s", async (_name, change) => {
    Object.assign(f.network.serverMetadata, change);
    expect(errorOf(await f.login())).toBe("server_error");
    expect(f.network.count(`${ISSUER}/oauth/par`)).toBe(0);
  });

  it("does not send a request to a private endpoint", async () => {
    f.network.serverMetadata.pushed_authorization_request_endpoint =
      "https://10.0.0.1/par";
    expect(errorOf(await f.login())).toBe("server_error");
    expect(f.network.count("https://10.0.0.1")).toBe(0);
    expect(f.events.map((e) => e.event)).toContain(
      AtprotoOauthLogEvent.SsrfBlocked,
    );
  });

  it.each<[string, () => Response]>([
    [
      "a redirect",
      () =>
        new Response(null, {
          status: 302,
          headers: { location: `${ISSUER}/elsewhere` },
        }),
    ],
    ["an HTML page", () => new Response("<p>", { status: 200 })],
    ["a 201", () => Response.json({}, { status: 201 })],
    ["an array", () => Response.json([])],
    [
      "a body that is too large",
      () => Response.json({ pad: "x".repeat(200_000) }),
    ],
  ])("refuses %s as server metadata", async (_name, answer) => {
    f.network.overrides.set(
      `${ISSUER}/.well-known/oauth-authorization-server`,
      answer,
    );
    expect(errorOf(await f.login())).toBe("server_error");
  });

  it.each<[string, () => Response]>([
    [
      "refuses",
      () => Response.json({ error: "invalid_client" }, { status: 400 }),
    ],
    [
      "gives no nonce",
      () => Response.json({ request_uri: "urn:x" }, { status: 201 }),
    ],
    [
      "gives no request_uri",
      () => Response.json({}, { status: 201, headers: { "dpop-nonce": "n" } }),
    ],
  ])("reports a pushed request that the server %s", async (_name, answer) => {
    f.network.overrides.set(`${ISSUER}/oauth/par`, answer);
    expect(errorOf(await f.login())).toBe("server_error");
  });
});

describe("requests from other sites", () => {
  it.each<[string, Record<string, string>]>([
    ["another origin", { origin: "https://evil.example" }],
    ["a subdomain", { origin: "https://blog.site.example" }],
    ["no evidence", {}],
    ["a null origin", { origin: "null", "sec-fetch-site": "cross-site" }],
  ])("does not start a sign-in or sign out for %s", async (_name, headers) => {
    await f.send(f.network.approve(await f.start()).href);
    const before = f.network.requests.length;
    const login = await f.post(
      "/atproto/login",
      { handle: "alice.com" },
      headers,
    );
    expect(login.status).toBe(403);
    expect((await f.post("/atproto/logout", {}, headers)).status).toBe(403);
    expect(f.network.requests).toHaveLength(before);
    expect((await f.session())?.did).toBe(ALICE);
  });

  it("accepts the site's own form under a no-referrer policy", async () => {
    const response = await f.post(
      "/atproto/login",
      { handle: "alice.com" },
      { origin: "null", "sec-fetch-site": "same-origin" },
    );
    expect(response.status).toBe(200);
  });

  it.each([
    "https://evil.example/",
    "//evil.example/",
    "/\\evil.example/",
    "https://site.example.evil.example/",
    "https://site.example@evil.example/",
    "javascript:alert(1)",
    "blob:https://site.example/x",
    "http://site.example/",
  ])("goes to the home page instead of %j", async (returnTo) => {
    const callback = f.network.approve(await f.start("alice.com", returnTo));
    const response = await f.send(callback.href);
    expect(response.headers.get("location")).toBe(`${SITE}/`);
  });

  it("keeps the query of return_to as it is, without an old error", async () => {
    for (const [returnTo, expected] of [
      ["/p?a&b=%20c#d", "/p?a&b=%20c#d"],
      ["/p?a=1&atproto_error=access_denied", "/p?a=1"],
    ] as const) {
      const callback = f.network.approve(await f.start("alice.com", returnTo));
      const response = await f.send(callback.href);
      expect(response.headers.get("location")).toBe(`${SITE}${expected}`);
    }
  });

  it("recognizes the site's own request for a baseUrl with a slash", () => {
    const own = new Request(SITE, { headers: { origin: SITE } });
    expect(isSameOriginRequest(own, `${SITE}/`)).toBe(true);
    expect(isSameOriginRequest(own, "https://evil.example/")).toBe(false);
  });

  it("refuses GET for sign-in and sign-out", async () => {
    for (const path of ["/atproto/login", "/atproto/logout"]) {
      const response = await f.send(`${path}?handle=alice.com`);
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
  });

  it("refuses a body that is not a small form", async () => {
    const headers = { origin: SITE };
    const typed = await f.send("/atproto/login", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: "{}",
    });
    expect(typed.status).toBe(415);
    const large = await f.post("/atproto/login", { handle: "a".repeat(9000) });
    expect(large.status).toBe(413);
  });
});

describe("the session", () => {
  const signIn = async (): Promise<void> => {
    await f.send(f.network.approve(await f.start()).href);
  };

  it("sets host-only cookies that scripts cannot read", async () => {
    const callback = f.network.approve(await f.start());
    const cookie = (await f.send(callback.href)).headers.get("set-cookie")!;
    expect(cookie).toMatch(
      /^__Host-atproto-session=[A-Za-z0-9_-]{43}; Path=\//,
    );
    for (const attribute of ["HttpOnly", "Secure", "SameSite=Lax"]) {
      expect(cookie).toContain(attribute);
    }
    expect(cookie).not.toContain("Domain");
  });

  it("ends on sign-out, also for a copy of the cookie", async () => {
    await signIn();
    const copy = f.cookies.get("__Host-atproto-session")!;
    const response = await f.post("/atproto/logout", { return_to: "/bye" });
    expect(response.headers.get("location")).toBe(`${SITE}/bye`);
    expect(f.cookies.has("__Host-atproto-session")).toBe(false);
    f.cookies.set("__Host-atproto-session", copy);
    expect(await f.session()).toBeNull();
  });

  it("ends when its time is over", async () => {
    f = new Fixture({ sessionLifetimeSeconds: 60 });
    await signIn();
    f.clock += 59_000;
    expect(await f.session()).not.toBeNull();
    f.clock += 1_000;
    expect(await f.session()).toBeNull();
  });

  it("gets a new token at each sign-in, and the old one stops working", async () => {
    await signIn();
    const old = f.cookies.get("__Host-atproto-session")!;
    await signIn();
    expect(f.cookies.get("__Host-atproto-session")).not.toBe(old);
    f.cookies.set("__Host-atproto-session", old);
    expect(await f.session()).toBeNull();
  });

  it("cannot be used from a copy of the database", async () => {
    await signIn();
    const token = f.cookies.get("__Host-atproto-session")!;
    const { results } = await env.AUTH_DB.prepare(
      "SELECT * FROM atproto_oauth_sessions",
    ).all();
    expect(results.length).toBeGreaterThan(0);
    expect(JSON.stringify(results)).not.toContain(token);
  });

  it("ignores a forged cookie", async () => {
    for (const value of ["x", "a".repeat(43), "' OR 1=1 --"]) {
      f.cookies.set("__Host-atproto-session", value);
      expect(await f.session()).toBeNull();
    }
  });
});

describe("client metadata", () => {
  it("describes a public client that asks only for the account's identity", async () => {
    f = new Fixture({ clientName: "Alice's site" });
    const response = await f.send("/oauth-client-metadata.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({
      client_id: `${SITE}/oauth-client-metadata.json`,
      client_name: "Alice's site",
      client_uri: SITE,
      redirect_uris: [`${SITE}/atproto/callback`],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      scope: "atproto",
      application_type: "web",
      token_endpoint_auth_method: "none",
      dpop_bound_access_tokens: true,
    });
    const head = await f.send("/oauth-client-metadata.json", {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("follows the configured paths", async () => {
    f = new Fixture({
      basePath: "/members/sign-in",
      clientMetadataPath: "/members/client.json",
    });
    const response = await f.send("/members/client.json");
    expect(await response.json()).toMatchObject({
      client_id: `${SITE}/members/client.json`,
      redirect_uris: [`${SITE}/members/sign-in/callback`],
    });
    expect((await f.send("/atproto/session")).status).toBe(404);
  });
});

describe("configuration", () => {
  it.each<[string, Partial<AtprotoOauthConfig>, RegExp]>([
    ["no URL", { baseUrl: "site.example" }, /not a valid URL/],
    ["plain http", { baseUrl: "http://site.example" }, /https origin/],
    ["a port", { baseUrl: "https://site.example:8443" }, /port/],
    ["a path", { baseUrl: "https://site.example/blog" }, /without a path/],
    ["localhost", { baseUrl: "http://localhost:8787" }, /127\.0\.0\.1/],
    ["a relative path", { basePath: "atproto" }, /basePath/],
    ["a path that climbs", { basePath: "/a/../b" }, /basePath/],
    ["no lifetime", { sessionLifetimeSeconds: 0 }, /sessionLifetimeSeconds/],
    ["an http directory", { plcDirectoryUrl: "http://plc.x" }, /plcDirectory/],
  ])("refuses %s", (_name, config, message) => {
    expect(() => createAtprotoOauth({ baseUrl: SITE, ...config })).toThrow(
      message,
    );
  });

  it("fails loudly without the D1 binding", async () => {
    const handler = createAtprotoOauth({ baseUrl: SITE });
    await expect(
      handler(
        new Request(`${SITE}/atproto/session`),
        {} as AtprotoOauthEnv,
        createExecutionContext(),
      ),
    ).rejects.toThrow(/AUTH_DB/);
  });
});

describe("observability", () => {
  it("logs no handle, DID, token, code or state", async () => {
    const authorize = await f.start();
    const callback = f.network.approve(authorize);
    await f.send(callback.href);
    await f.login("nobody.com");
    await f.post("/atproto/logout", {});
    const log = JSON.stringify(f.events);
    for (const secret of [
      "alice.com",
      "nobody.com",
      ALICE,
      callback.searchParams.get("state")!,
      callback.searchParams.get("code")!,
      f.cookies.get("__Host-atproto-browser")!,
    ]) {
      expect(log).not.toContain(secret);
    }
    expect(f.events.map((entry) => entry.event)).toEqual([
      AtprotoOauthLogEvent.LoginStarted,
      AtprotoOauthLogEvent.CallbackApproved,
      AtprotoOauthLogEvent.LoginRejected,
      AtprotoOauthLogEvent.LoggedOut,
    ]);
  });

  it("does not log a handle or DID when it refuses a redirect", async () => {
    const away = (): Response =>
      new Response(null, {
        status: 302,
        headers: {
          location: "https://loop-person.com/.well-known/atproto-did",
        },
      });
    f.network.overrides.set(
      "https://loop-person.com/.well-known/atproto-did",
      away,
    );
    f.network.overrides.set(
      "https://secret-person.com/.well-known/did.json",
      away,
    );
    await f.login("loop-person.com");
    await f.login("did:web:secret-person.com");
    expect(f.reasons(AtprotoOauthLogEvent.SsrfBlocked)).toEqual([
      "too_many_redirects",
      "too_many_redirects",
    ]);
    expect(JSON.stringify(f.events)).not.toMatch(/loop-person|secret-person/);
  });

  it("answers 500 without details when D1 fails", async () => {
    const broken = {
      AUTH_DB: {
        batch: () => Promise.reject(new Error("D1_ERROR secret detail")),
        prepare: () => ({}),
      },
    } as unknown as AtprotoOauthEnv;
    const response = await f.handler(
      new Request(`${SITE}/atproto/session`, {
        headers: { cookie: `__Host-atproto-session=${"a".repeat(43)}` },
      }),
      broken,
      createExecutionContext(),
    );
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Internal Server Error");
  });
});
