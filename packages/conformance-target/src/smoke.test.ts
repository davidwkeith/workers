/**
 * Per-mount smoke tests: every mounted package answers its cheapest request
 * (spec: "composition regressions are caught by ordinary pnpm test"). These
 * assert reachability + the protocol-certain response, not protocol depth —
 * that lives in each package's own tests.
 */

import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { fakeAccess } from "./fake-access.js";
import type { ConformanceEnv } from "./index.js";
import worker from "./index.js";

const testEnv = env as unknown as ConformanceEnv;
const BASE = "https://conformance.test";

/** What Cloudflare Access puts on a request once the owner has signed in. */
let owner: Record<string, string>;

beforeAll(async () => {
  const access = await fakeAccess(testEnv);
  owner = await access.headers();
  vi.stubGlobal("fetch", access.fetch);
});
afterAll(() => vi.unstubAllGlobals());

// A real deployment creates the D1 schemas at deploy time via `POST
// /admin/init` (see README.md); the test harness does the same here, through
// the same mounted route rather than importing store internals directly.
beforeAll(async () => {
  const res = await worker.fetch(
    new Request(`${BASE}/admin/init`, {
      method: "POST",
      headers: { authorization: "Bearer conformance-test-admin-token" },
    }) as unknown as Parameters<typeof worker.fetch>[0],
    testEnv,
    createExecutionContext(),
  );
  if (res.status !== 200) {
    throw new Error(`admin init failed: ${res.status} ${await res.text()}`);
  }
});

function call(path: string, init?: RequestInit): Promise<Response> {
  // `worker.fetch` is typed via `ExportedHandler`, which expects the
  // Workers-runtime `IncomingRequestCfProperties`; a plain test `Request` has
  // no `cf` object at all. The mismatch is type-only — workerd supplies `cf`
  // at runtime regardless — so assert through `unknown`.
  const request = new Request(`${BASE}${path}`, init) as unknown as Parameters<
    typeof worker.fetch
  >[0];
  return worker.fetch(request, testEnv, createExecutionContext());
}

/** An IndieAuth authorization request. */
const indieAuthRequest = (extra: Record<string, string> = {}): string =>
  `/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: "https://app.example/",
    redirect_uri: "https://app.example/callback",
    state: "s1",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    ...extra,
  })}`;

/** Where a redirect to this target goes, as a path for `call`. */
function redirectPath(response: Response): string {
  const { origin, pathname, search } = new URL(
    response.headers.get("location") ?? "",
  );
  expect(origin).toBe(BASE);
  return pathname + search;
}

/** Open an authorization request, and give the path of the login page it leads to. */
async function startSignIn(path: string): Promise<string> {
  const start = await call(path);
  expect(start.status, await start.clone().text()).toBe(303);
  const login = redirectPath(start);
  expect(login).toMatch(/^\/auth\/login\?/);
  return login;
}

/** Where the Approve button of the login page goes, once the owner has signed in. */
async function pressApprove(login: string): Promise<string> {
  const page = await call(login, { headers: owner });
  expect(page.status).toBe(200);
  const html = await page.text();
  const unescape = (text = "") =>
    text
      .replaceAll("&quot;", '"')
      .replaceAll("&gt;", ">")
      .replaceAll("&lt;", "<")
      .replaceAll("&amp;", "&");
  const fields = [...html.matchAll(/name="([^"]*)" value="([^"]*)"/g)].map(
    ([, name, value]): [string, string] => [unescape(name), unescape(value)],
  );
  const action = /<form action="([^"]+)">/.exec(html)?.[1];
  return `${action}?${new URLSearchParams(fields)}`;
}

/** Runs sign-in → authorize → token with no DPoP proof for `scope`. */
const bearerTokenRequest = async (scope: string): Promise<Response> => {
  const login = await startSignIn(indieAuthRequest({ scope }));
  const authorized = await call(await pressApprove(login));
  const code = new URL(
    authorized.headers.get("location") ?? "",
  ).searchParams.get("code");
  expect(code).toBeTruthy();
  return call("/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code ?? "",
      client_id: "https://app.example/",
      redirect_uri: "https://app.example/callback",
      // RFC 7636 Appendix B: the verifier for the challenge above.
      code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    }).toString(),
  });
};

describe("admin", () => {
  it("rejects an unauthenticated init request", async () => {
    const res = await call("/admin/init", { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("initializes the D1 schemas for the admin bearer", async () => {
    const res = await call("/admin/init", {
      method: "POST",
      headers: { authorization: "Bearer conformance-test-admin-token" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { initialized: Record<string, string> };
    expect(body.initialized["@dwk/indieauth"]).toBe("initialized");
    expect(body.initialized["@dwk/micropub"]).toBe("initialized");
    expect(body.initialized["@dwk/microsub"]).toBe("initialized");
    expect(body.initialized["@dwk/websub"]).toContain("unavailable");
    expect(body.initialized["@dwk/webmention"]).toContain("unavailable");
  });
});

describe("home", () => {
  it("serves the h-card identity page with endpoint discovery links", async () => {
    const res = await call("/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    expect(body).toContain('class="h-card"');
    expect(body).toContain('rel="micropub"');
    expect(body).toContain('rel="webmention"');
    expect(body).toContain('rel="authorization_endpoint"');
  });

  it("serves the owner WebID profile document as Turtle", async () => {
    const res = await call("/profile/card");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/turtle");
    expect(await res.text()).toContain("#me");
  });

  it("404s unmounted paths", async () => {
    const res = await call("/no-such-mount");
    expect(res.status).toBe(404);
  });

  it("serves the webmention.rocks/sender source page with a link per target", async () => {
    const res = await call("/webmention-qa-source");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const body = await res.text();
    for (const path of [
      "test/1",
      "test/23/page",
      "update/1",
      "update/2",
      "delete/1",
    ]) {
      expect(body).toContain(`href="https://webmention.rocks/${path}"`);
    }
  });
});

describe("discovery", () => {
  it("names the remote-interaction page in webfinger, and shows it only to the owner", async () => {
    const jrd = (await (
      await call(
        "/.well-known/webfinger?resource=acct:conformance@conformance.test",
      )
    ).json()) as { links: { rel: string; template?: string }[] };
    expect(
      jrd.links.find((l) => l.rel === "http://ostatus.org/schema/1.0/subscribe")
        ?.template,
    ).toBe(`${BASE}/authorize_interaction?uri={uri}`);

    const uri = encodeURIComponent(`${BASE}/`);
    const login = await startSignIn(`/authorize_interaction?uri=${uri}`);
    expect(login).toBe(`/auth/login?uri=${uri}&flow=interaction`);

    const refused = await call(login);
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain("your own site");
    const page = await call(login, { headers: owner });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("This is your own site");
  });

  it("webfinger resolves the test acct: resource", async () => {
    const res = await call(
      "/.well-known/webfinger?resource=acct:conformance@conformance.test",
    );
    expect(res.status).toBe(200);
    const jrd = (await res.json()) as { subject: string };
    expect(jrd.subject).toBe("acct:conformance@conformance.test");
  });

  it("host-meta advertises the lrdd template", async () => {
    const res = await call("/.well-known/host-meta");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("lrdd");
  });
});

describe("@dwk/indieauth", () => {
  it("serves OAuth server metadata with the deployment issuer", async () => {
    const res = await call("/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const meta = (await res.json()) as { issuer: string };
    expect(meta.issuer).toBe(BASE);
  });

  it("rejects an authorization request without client_id", async () => {
    const res = await call("/authorize");
    expect(res.status).toBe(400);
  });

  it("sends the browser to the login path, which shows nothing without Access", async () => {
    const login = await startSignIn(indieAuthRequest());
    const visitors: Record<string, string>[] = [
      {},
      { "cf-access-authenticated-user-email": "owner@example.com" },
    ];
    for (const headers of visitors) {
      const refused = await call(login, { headers });
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain("consent");
    }
  });

  it("completes the sign-in with an authorization code", async () => {
    const login = await startSignIn(indieAuthRequest());
    const authorized = await call(await pressApprove(login));
    expect(authorized.status).toBe(302);
    const redirect = new URL(authorized.headers.get("location") ?? "");
    expect(`${redirect.origin}${redirect.pathname}`).toBe(
      "https://app.example/callback",
    );
    expect(redirect.searchParams.get("code")).toBeTruthy();
    expect(redirect.searchParams.get("state")).toBe("s1");
  });

  it("asks again when the approved request was changed or is too old", async () => {
    const approved = await pressApprove(
      await startSignIn(indieAuthRequest({ scope: "create" })),
    );
    const changed = (name: string, value: string) => {
      const url = new URL(approved, BASE);
      url.searchParams.set(name, value);
      return url.pathname + url.search;
    };
    await startSignIn(changed("scope", "create delete"));
    await startSignIn(changed("state", "s2"));
    await startSignIn(changed("redirect_uri", "https://app.example/other"));
    await startSignIn(changed("code_challenge", "A".repeat(43)));
    await startSignIn(changed("resource", `${BASE}/micropub`));
    await startSignIn(changed("consent", "9999999999999.x"));

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 301_000 });
    try {
      await startSignIn(approved);
    } finally {
      vi.useRealTimers();
    }
  });

  it("escapes what the request says on the login page, and refuses to be framed", async () => {
    const query = new URLSearchParams({
      flow: "indieauth",
      client_id: '"><script>alert(1)</script>',
    });
    const page = await call(`/auth/login?${query}`, { headers: owner });
    expect(await page.text()).not.toContain("<script>");
    expect(page.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
  });

  it("has nothing to approve on the login path without a request", async () => {
    expect((await call("/auth/login", { headers: owner })).status).toBe(400);
    const post = await call("/auth/login", { method: "POST", headers: owner });
    expect(post.status).toBe(405);
  });

  // micropub.rocks sends no DPoP proof, so it needs an unbound Bearer token
  // that the Micropub mount accepts (conformance/micropub-qa.md).

  it("issues a Bearer token without DPoP that only Micropub accepts", async () => {
    const token = await bearerTokenRequest("create update read");
    expect(token.status, await token.clone().text()).toBe(200);
    const granted = (await token.json()) as {
      access_token: string;
      token_type: string;
      scope: string;
    };
    expect(granted.token_type).toBe("Bearer");
    // `read` is not a Micropub scope, so the Bearer policy strips it.
    expect(granted.scope).toBe("create update");

    const auth = { authorization: `Bearer ${granted.access_token}` };
    const config = await call("/micropub?q=config", { headers: auth });
    expect(config.status, await config.clone().text()).toBe(200);

    // Every other mount stays DPoP-only.
    const microsub = await call("/microsub?action=channels", { headers: auth });
    expect(microsub.status).toBe(401);
  });

  it("refuses a Bearer token for non-Micropub scopes only", async () => {
    const token = await bearerTokenRequest("read");
    expect(token.status).toBe(400);
    expect(((await token.json()) as { error: string }).error).toBe(
      "invalid_scope",
    );
  });
});

describe("IndieWeb endpoints", () => {
  it("micropub config query requires a token", async () => {
    const res = await call("/micropub?q=config");
    expect(res.status).toBe(401);
  });

  it("microsub requires a token", async () => {
    const res = await call("/microsub?action=channels");
    expect(res.status).toBe(401);
  });

  it("webmention rejects a mention without source/target", async () => {
    const res = await call("/webmention", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "source=",
    });
    expect(res.status).toBe(400);
  });

  it("webmention accepts a well-formed mention for our origin", async () => {
    const res = await call("/webmention", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        source: "https://sender.example/post",
        target: `${BASE}/`,
      }).toString(),
    });
    // Async verification via WEBMENTION_QUEUE: the spec allows 201 (status
    // resource created) or 202 (accepted for processing).
    expect([201, 202]).toContain(res.status);
  });

  it("webmention send trigger rejects an unauthenticated request", async () => {
    const res = await call("/webmention/send", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "https://sender.example/post",
        target: "https://receiver.example/post",
      }),
    });
    expect(res.status).toBe(401);
  });

  it("webmention send trigger rejects a malformed body for the admin bearer", async () => {
    const res = await call("/webmention/send", {
      method: "POST",
      headers: {
        authorization: "Bearer conformance-test-admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ source: "https://sender.example/post" }),
    });
    expect(res.status).toBe(400);
  });

  it("webmention send trigger discovers no endpoint for an SSRF-blocked target", async () => {
    const res = await call("/webmention/send", {
      method: "POST",
      headers: {
        authorization: "Bearer conformance-test-admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        source: "https://sender.example/post",
        // A private/loopback target is rejected by @dwk/safe-fetch before any
        // network call, so this is deterministic without a live receiver.
        target: "http://127.0.0.1/blocked",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      endpoint: string | null;
      delivered: boolean;
    };
    expect(body.endpoint).toBeNull();
    expect(body.delivered).toBe(false);
  });

  const subscribe = (topic: string): Promise<Response> =>
    call("/websub", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        "hub.mode": "subscribe",
        "hub.topic": topic,
        "hub.callback": "https://subscriber.example/cb",
      }).toString(),
    });

  it("websub accepts the home page and the websub.rocks hub tests as topics", async () => {
    for (const topic of [
      `${BASE}/`,
      BASE,
      "https://websub.rocks/hub/100/pub/Xa3_9k2LmQ",
    ]) {
      expect((await subscribe(topic)).status, topic).toBe(202);
    }
  });

  it("websub rejects a topic that only looks like one of websub.rocks", async () => {
    for (const topic of [
      "http://websub.rocks/hub/100/pub/abc",
      "https://websub.rocks.evil.example/hub/100/pub/abc",
      "https://evil.example/https://websub.rocks/hub/100/pub/abc",
      "https://websub.rocks/hub/100/pub/abc?next=https://evil.example",
      "https://websub.rocks/hub/100/pub/../../../blog",
      "https://websub.rocks/blog/100/abc",
    ]) {
      expect((await subscribe(topic)).status, topic).toBe(400);
    }
  });

  it("websub rejects a subscription for a foreign topic", async () => {
    const res = await call("/websub", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        "hub.mode": "subscribe",
        "hub.topic": "https://evil.example/feed",
        "hub.callback": "https://subscriber.example/cb",
      }).toString(),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe("@dwk/mastodon-api", () => {
  it("serves instance metadata", async () => {
    const res = await call("/api/v1/instance");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { title: string };
    expect(body.title).toBe("Conformance Target");
  });

  it("answers /oauth/userinfo, which is not below /api/", async () => {
    const res = await call("/oauth/userinfo");
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "The access token is invalid" });
  });

  it("shows the scopes on the login page and approves only those", async () => {
    const redirectUri = "https://app.example/callback";
    const app = (await (
      await call("/api/v1/apps", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Test app",
          redirect_uris: redirectUri,
          scopes: "read write",
        }),
      })
    ).json()) as { client_id: string };
    // The app can leave `scope` out: it then gets the scopes it registered.
    const request = (extra: Record<string, string> = {}) =>
      `/oauth/authorize?${new URLSearchParams({
        client_id: app.client_id,
        redirect_uri: redirectUri,
        response_type: "code",
        ...extra,
      })}`;
    const all = await call(await startSignIn(request()), { headers: owner });
    expect(await all.text()).toContain("Requested scopes: read write");

    const approval = await pressApprove(
      await startSignIn(request({ scope: "read" })),
    );
    const wider = new URL(approval, BASE);
    wider.searchParams.set("scope", "read write");
    await startSignIn(wider.pathname + wider.search);

    const approved = await call(approval);
    expect(approved.headers.get("location")).toContain(`${redirectUri}?code=`);
  });

  it("does not take a consent for the other server", async () => {
    const params = new URLSearchParams({
      client_id: "https://app.example/",
      redirect_uri: "https://app.example/callback",
      state: "s1",
    });
    // Without PKCE both flows sign the same fields, so only the flow differs.
    const consent = async (flow: string) =>
      new URL(
        await pressApprove(`/auth/login?${params}&flow=${flow}`),
        BASE,
      ).searchParams.get("consent");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      expect(await consent("indieauth")).toBe(await consent("indieauth"));
      expect(await consent("indieauth")).not.toBe(await consent("mastodon"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an authorization request for an unknown client", async () => {
    const params = new URLSearchParams({
      client_id: "https://app.example/",
      redirect_uri: "https://app.example/callback",
      response_type: "code",
    });
    const res = await call(`/oauth/authorize?${params}`);
    expect(res.status).toBe(400);
  });
});

describe("storage and identity endpoints", () => {
  it("solid pod denies an anonymous read", async () => {
    const res = await call("/pod/");
    // Owner-only default ACL. If the package's default makes the pod root
    // public-readable (check its handler tests), change this to 200.
    expect(res.status).toBe(401);
  });

  it("solid pod admits the admin bearer as owner", async () => {
    const res = await call("/pod/", {
      headers: { authorization: "Bearer conformance-test-admin-token" },
    });
    // Deviation from the brief: the owner bypasses WAC entirely (no 401/403),
    // but the pod root container is lazily materialized — on a freshly
    // provisioned pod with nothing ever written, `store.head("/")` finds
    // nothing and `#read` 404s even for the owner (see
    // packages/solid-pod/src/pod.ts `#read`, and the LDP suite's root-GET
    // test at packages/solid-pod/src/index.test.ts:1415, which only gets 200
    // after a prior POST creates a child). 404 here proves WAC let the owner
    // through (not a 401/403 auth denial); it is not "not implemented".
    expect(res.status).toBe(404);
  });

  it("webdav door challenges with Basic", async () => {
    const res = await call("/dav/", { method: "PROPFIND" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate") ?? "").toContain("Basic");
  });

  it("mints an app password and writes through the WebDAV door", async () => {
    const mint = await call("/dav-credentials", {
      method: "POST",
      headers: {
        authorization: "Bearer conformance-test-admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        label: "smoke",
        scope: { modes: ["read", "write"] },
      }),
    });
    expect(mint.status).toBe(201);
    const cred = (await mint.json()) as { username: string; secret: string };
    const put = await call("/dav/smoke.txt", {
      method: "PUT",
      headers: {
        authorization: `Basic ${btoa(`${cred.username}:${cred.secret}`)}`,
        "content-type": "text/plain",
      },
      body: "hello",
    });
    expect(put.status).toBe(201);
  });

  it("remotestorage denies an anonymous private read", async () => {
    const res = await call("/storage/conformance/notes/today");
    expect(res.status).toBe(401);
  });

  describe("tokens for the remoteStorage suite", () => {
    const mint = (init: RequestInit = {}): Promise<Response> =>
      call("/storage-tokens", {
        method: "POST",
        headers: { authorization: "Bearer conformance-test-admin-token" },
        ...init,
      });
    const settings = async (): Promise<Record<string, string>> => {
      const res = await mint();
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      return (await res.json()) as Record<string, string>;
    };
    const status = async (
      method: string,
      path: string,
      token = "",
    ): Promise<number> => {
      const res = await call(path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(method === "PUT" ? { "content-type": "text/plain" } : {}),
        },
        ...(method === "PUT" ? { body: "hello" } : {}),
      });
      await res.body?.cancel();
      return res.status;
    };

    it("are only for the owner", async () => {
      expect((await mint({ headers: {} })).status).toBe(401);
      expect(
        (await mint({ headers: { authorization: "Bearer wrong" } })).status,
      ).toBe(401);
      expect((await mint({ method: "GET" })).status).toBe(405);
    });

    it("give each token its own access, in one account", async () => {
      const config = await settings();
      expect(config.storage_base_url).toBe(`${BASE}/storage/conformance`);
      const own = "/storage/conformance";
      const other = new URL(config.storage_base_url_other ?? "").pathname;

      expect([200, 201]).toContain(
        await status("PUT", `${own}/api-test/a`, config.token),
      );
      expect(await status("GET", `${own}/api-test/a`, config.token)).toBe(200);
      expect(
        await status("GET", `${own}/api-test/a`, config.read_only_token),
      ).toBe(200);
      expect(await status("GET", `${own}/`, config.root_token)).toBe(200);

      for (const refused of [
        status("PUT", `${own}/api-test/b`, config.read_only_token),
        status("PUT", `${own}/elsewhere/b`, config.token),
        status("GET", `${own}/`, config.token),
        status("GET", `${other}/api-test/a`, config.token),
        status("GET", `${other}/api-test/a`, config.root_token),
      ]) {
        expect([401, 403]).toContain(await refused);
      }
    });

    it("do not work when they are changed or too old", async () => {
      const { root_token: token = "" } = await settings();
      const path = "/storage/conformance/api-test/";
      const [payload = "", signature = ""] = token.split(".");
      const forged = btoa(
        atob(payload.replaceAll("-", "+").replaceAll("_", "/")).replace(
          '"exp":1',
          '"exp":9',
        ),
      ).replaceAll("=", "");
      expect(forged).not.toBe(payload);
      expect(await status("GET", path, `${forged}.${signature}`)).toBe(401);
      expect(await status("GET", path, "not.a-token")).toBe(401);

      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 60 * 1000 });
      try {
        expect(await status("GET", path, token)).toBe(401);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("webauthn registration options endpoint is mounted", async () => {
    const res = await call("/webauthn/register/options", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "conformance" }),
    });
    expect(res.status).not.toBe(404);
    expect(res.status).toBeLessThan(500);
  });

  it("atproto sign-in shows its form and sends an error back to it", async () => {
    const client = await call("/oauth-client-metadata.json");
    expect(await client.json()).toMatchObject({
      client_id: `${BASE}/oauth-client-metadata.json`,
      redirect_uris: [`${BASE}/atproto/callback`],
    });
    const page = await call("/atproto-sign-in");
    expect(await page.text()).toContain('action="/atproto/login"');

    const login = await call("/atproto/login", {
      method: "POST",
      headers: { origin: BASE },
      body: new URLSearchParams({ handle: "?", return_to: "/atproto-sign-in" }),
    });
    expect(login.status).toBe(303);
    const back = await call(redirectPath(login));
    expect(await back.text()).toContain("<code>invalid_handle</code>");
    const forged = await call("/atproto-sign-in?atproto_error=<b>x</b>");
    expect(await forged.text()).not.toContain("<b>");
  });

  it("vc verify endpoint is mounted", async () => {
    const res = await call("/credentials/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).not.toBe(404);
    expect(res.status).toBeLessThan(500);
  });

  it("serves the ActivityPub actor document", async () => {
    const res = await call("/users/conformance", {
      headers: { accept: "application/activity+json" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      preferredUsername: "conformance",
      published: "2026-07-05T18:30:44.000Z",
    });
  });

  it("serves nodeinfo discovery", async () => {
    const res = await call("/.well-known/nodeinfo");
    expect(res.status).toBe(200);
  });

  it("serves the atproto DID binding", async () => {
    const res = await call("/.well-known/atproto-did");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("did:web:conformance.test");
  });
});

// The receiver checks of https://github.com/csarven/ldn-tests, and the limits
// that let an open inbox stand on the internet.
describe("public LDN inbox", () => {
  const INBOX = "/ldn/inbox/";
  const NOTE = JSON.stringify({
    "@id": "http://example.net/note#foo",
    "http://schema.org/citation": {
      "@id": "http://example.org/article#results",
    },
  });
  const post = (
    body = NOTE,
    headers: Record<string, string> = {},
    path = INBOX,
  ): Promise<Response> =>
    call(path, {
      method: "POST",
      headers: { "content-type": "application/ld+json", ...headers },
      body,
    });

  it("says which notifications it takes", async () => {
    const res = await call(INBOX, { method: "OPTIONS" });
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get("accept-post")).toContain("application/ld+json");
  });

  it("takes a notification from anybody, and lists and serves it", async () => {
    const created = await post(NOTE, {
      "content-type":
        'application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
      slug: "hello",
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const location = created.headers.get("location") ?? "";
    expect(location).toMatch(`${BASE}${INBOX}`);
    const path = new URL(location).pathname;

    const listing = await call(INBOX, {
      headers: { accept: "application/ld+json" },
    });
    expect(listing.status).toBe(200);
    expect(listing.headers.get("content-type")).toContain(
      "application/ld+json",
    );
    const text = await listing.text();
    expect(text).toContain("http://www.w3.org/ns/ldp#contains");
    expect(text).toContain(location);

    for (const accept of ["application/ld+json", "*/*"]) {
      const note = await call(path, { headers: { accept } });
      expect(note.status, accept).toBe(200);
      expect(note.headers.get("content-type"), accept).toMatch(
        /^(application\/ld\+json|text\/turtle)/,
      );
      expect(await note.text(), accept).toContain(
        "http://example.org/article#results",
      );
    }
  });

  it("does not let anybody change a notification or the access rule", async () => {
    const path = new URL((await post()).headers.get("location") ?? "").pathname;
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      for (const target of [path, INBOX, `${INBOX}.acl`]) {
        const res = await call(target, {
          method,
          headers: {
            "content-type": "text/turtle",
            authorization: "Bearer conformance-test-admin-token",
          },
          ...(method === "DELETE" ? {} : { body: "<#a> <#b> <#c> ." }),
        });
        expect(res.status, `${method} ${target}`).toBe(405);
      }
    }
    expect((await call(`${INBOX}.acl`)).status).toBe(401);
    expect((await post(NOTE, {}, path)).status).toBe(405);
    expect((await call(path)).status).toBe(200);
  });

  it("refuses what is not a small RDF document", async () => {
    const html = await post("<script>1</script>", {
      "content-type": "text/html",
    });
    expect(html.status).toBe(415);
    expect((await post("{ not JSON")).status).toBe(400);
    const long = JSON.stringify({ "http://example.org/p": "x".repeat(70_000) });
    expect((await post(long)).status).toBe(413);
  });

  it("is full after 100 notifications, and empty again after the daily run", async () => {
    // In parallel: the limit holds for requests that arrive at the same time.
    let full = 0;
    for (let batch = 0; batch < 6; batch++) {
      const statuses = await Promise.all(
        Array.from({ length: 20 }, async () => (await post()).status),
      );
      full += statuses.filter((status) => status === 429).length;
    }
    expect(full).toBeGreaterThan(0);
    const listing = await (
      await call(INBOX, { headers: { accept: "application/ld+json" } })
    ).json<Record<string, { "@id": string }[]>[]>();
    expect(
      listing.flatMap(
        (node) => node["http://www.w3.org/ns/ldp#contains"] ?? [],
      ),
    ).toHaveLength(100);

    const run = (time: string, runEnv = testEnv): Promise<void> =>
      Promise.resolve(
        worker.scheduled(
          {
            scheduledTime: Date.parse(time),
            cron: "*/15 * * * *",
            noRetry() {},
          } as unknown as ScheduledController,
          runEnv,
          createExecutionContext(),
        ),
      );
    await run("2026-12-24T03:45:00Z");
    expect((await post()).status).toBe(429);
    // The garbage collector fails here, and the inbox must be emptied anyway.
    await expect(
      run("2026-12-24T04:00:00Z", {
        ...testEnv,
        GC_DB: undefined as unknown as D1Database,
      }),
    ).rejects.toThrow("A scheduled job failed");
    expect((await post()).status).toBe(201);
  }, 60_000);
});

describe("queue and scheduled handlers", () => {
  function emptyBatch(queue: string): MessageBatch<never> {
    return {
      queue,
      messages: [],
      ackAll() {},
      retryAll() {},
    } as unknown as MessageBatch<never>;
  }

  it("dispatches known queues and rejects unknown ones", async () => {
    const ctx = createExecutionContext();
    await expect(
      worker.queue(emptyBatch("conformance-webmention"), testEnv, ctx),
    ).resolves.toBeUndefined();
    await expect(
      worker.queue(emptyBatch("conformance-websub"), testEnv, ctx),
    ).resolves.toBeUndefined();
    await expect(
      worker.queue(emptyBatch("conformance-microsub"), testEnv, ctx),
    ).resolves.toBeUndefined();
    await expect(
      worker.queue(emptyBatch("no-such-queue"), testEnv, ctx),
    ).rejects.toThrow(/unknown queue/);
  });

  it("runs the shared GC pass", async () => {
    const controller = {
      scheduledTime: Date.now(),
      cron: "*/15 * * * *",
      noRetry() {},
    } as unknown as ScheduledController;
    await expect(
      worker.scheduled(controller, testEnv, createExecutionContext()),
    ).resolves.toBeUndefined();
  });
});

describe("post permalinks", () => {
  it("serves a Micropub post at its permalink, and 410 once deleted", async () => {
    const token = await bearerTokenRequest("create delete");
    const { access_token } = (await token.json()) as { access_token: string };
    const auth = { authorization: `Bearer ${access_token}` };

    const created = await call("/micropub", {
      method: "POST",
      headers: { ...auth, "content-type": "application/x-www-form-urlencoded" },
      body: "h=entry&content=Hello+%3Cworld%3E",
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const location = new URL(created.headers.get("location") ?? "");
    expect(location.origin).toBe(BASE);

    const page = await call(location.pathname);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('class="h-entry"');
    expect(html).toContain(
      '<span class="e-content">Hello &lt;world&gt;</span>',
    );

    const deleted = await call("/micropub", {
      method: "POST",
      headers: { ...auth, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        action: "delete",
        url: location.href,
      }).toString(),
    });
    expect(deleted.status, await deleted.clone().text()).toBeLessThan(300);
    expect((await call(location.pathname)).status).toBe(410);
  });

  it("gives a class only to a plain property name", async () => {
    const token = await bearerTokenRequest("create");
    const { access_token } = (await token.json()) as { access_token: string };
    const created = await call("/micropub", {
      method: "POST",
      headers: {
        authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: ["h-entry"],
        properties: { content: ["x"], rating: ["5"], 'a"><b>': ["y"] },
      }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const page = await call(
      new URL(created.headers.get("location") ?? "").pathname,
    );
    expect(page.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    const html = await page.text();
    expect(html).toContain('<span class="p-rating">5</span>');
    expect(html).toContain('<span class="">y</span>');
    expect(html).not.toContain("<b>");
  });

  it("renders a nested h-cite by its URL, not as JSON", async () => {
    const token = await bearerTokenRequest("create");
    const { access_token } = (await token.json()) as { access_token: string };
    const created = await call("/micropub", {
      method: "POST",
      headers: {
        authorization: `Bearer ${access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: ["h-entry"],
        properties: {
          content: ["A reply"],
          "in-reply-to": [
            {
              type: ["h-cite"],
              properties: {
                url: ["https://example.com/post"],
                name: ["A post"],
              },
            },
          ],
        },
      }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const location = new URL(created.headers.get("location") ?? "");
    const html = await (await call(location.pathname)).text();
    expect(html).toContain(
      '<span class="u-in-reply-to">https://example.com/post</span>',
    );
  });

  it("404s a static-asset probe without a store lookup", async () => {
    expect((await call("/favicon.ico")).status).toBe(404);
    expect((await call("/.env")).status).toBe(404);
  });
});
