import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createPushApp,
  createPushService,
  createVapidKey,
  type PushApp,
} from "../../../test/push-app.js";
import type { MastodonApiConfig } from "./config.js";
import { sha256Hex } from "./encoding.js";
import {
  createPushSender,
  pushMessage,
  type PushNotification,
} from "./push-send.js";
import { createMastodonStore } from "./store.js";
import {
  api,
  obtainAccessToken,
  resetDb,
  testConfig,
  testEnv,
} from "./test-harness.js";
import { vapidPublicKey, type WebPushConfig } from "./web-push.js";

const PATH = "https://owner.example/api/v1/push/subscription";
const ENDPOINT = "https://relay.example/push/a1b2/owner@owner.example";
const USER_AGENT = "test";

let webPush: WebPushConfig;
let config: MastodonApiConfig;
let app: PushApp;

beforeAll(async () => {
  webPush = {
    privateKey: await createVapidKey(),
    contact: "mailto:owner@owner.example",
  };
  config = { ...testConfig, webPush };
  app = await createPushApp();
});

beforeEach(resetDb);

/** The parameters that Ice Cubes sends, all of them in the query. */
function subscription(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    "subscription[endpoint]": ENDPOINT,
    "subscription[keys][p256dh]": app.keys.p256dh,
    "subscription[keys][auth]": app.keys.auth,
    "data[alerts][mention]": "true",
    "data[alerts][status]": "false",
    "data[alerts][follow]": "true",
    "data[alerts][reblog]": "false",
    "data[alerts][favourite]": "true",
    "data[alerts][poll]": "true",
    policy: "all",
    ...overrides,
  };
}

function call(
  method: string,
  token: string | null,
  params: Record<string, string> = {},
  cfg: MastodonApiConfig = config,
): Promise<Response> {
  return api(cfg)(
    new Request(`${PATH}?${new URLSearchParams(params)}`, {
      method,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }),
  );
}

async function subscribe(
  token: string,
  overrides: Record<string, string> = {},
): Promise<{ id: number }> {
  const response = await call("POST", token, subscription(overrides));
  expect(response.status).toBe(200);
  return (await response.json()) as { id: number };
}

const like: PushNotification = {
  id: "117212345678901249",
  type: "favourite",
  actor: "https://remote.example/users/alice",
  profile: {
    actor: "https://remote.example/users/alice",
    preferredUsername: "alice",
    name: "Alice &amp; Bob",
  },
  post: { type: "Note", content: "<p>One &lt;b&gt;</p><p>two</p>" },
};

function sender(service = createPushService(), cfg = webPush) {
  return createPushSender({
    webPush: cfg,
    env: testEnv,
    fetch: service.fetch,
    userAgent: USER_AGENT,
  });
}

describe("/api/v1/push/subscription", () => {
  it("does not exist without a key", async () => {
    const token = await obtainAccessToken();
    for (const method of ["POST", "GET", "PUT", "DELETE"]) {
      const response = await call(method, token, subscription(), testConfig);
      expect(response.status, method).toBe(404);
    }
  });

  it("needs the owner's token with the push scope", async () => {
    const readOnly = await obtainAccessToken("authorization_code", "read");
    const forApp = await obtainAccessToken("client_credentials");
    for (const method of ["POST", "GET", "PUT", "DELETE"]) {
      const status = async (token: string | null) =>
        (await call(method, token, subscription())).status;
      expect(await status(null), method).toBe(401);
      expect(await status(readOnly), method).toBe(403);
      expect(await status(forApp), method).toBe(422);
    }
  });

  it("takes the request of Ice Cubes, and answers what it decodes", async () => {
    const token = await obtainAccessToken("authorization_code", "push");
    expect((await call("GET", token)).status).toBe(404);

    const created = await call("POST", token, subscription());
    expect(created.status).toBe(200);
    const body = await created.json();
    expect(body).toEqual({
      id: expect.any(Number),
      endpoint: ENDPOINT,
      standard: false,
      policy: "all",
      server_key: vapidPublicKey(webPush),
      alerts: {
        mention: true,
        quote: false,
        status: false,
        reblog: false,
        follow: true,
        follow_request: false,
        favourite: true,
        poll: true,
        update: false,
        quoted_update: false,
        "admin.sign_up": false,
        "admin.report": false,
      },
    });
    expect(await (await call("GET", token)).json()).toEqual(body);
  });

  it("takes a form and JSON too", async () => {
    const token = await obtainAccessToken();
    const post = (init: RequestInit) =>
      api(config)(
        new Request(PATH, {
          method: "POST",
          ...init,
          headers: { ...init.headers, authorization: `Bearer ${token}` },
        }),
      );
    const form = await post({ body: new URLSearchParams(subscription()) });
    expect(await form.json()).toMatchObject({
      endpoint: ENDPOINT,
      standard: false,
      alerts: { mention: true, reblog: false },
    });
    const json = await post({
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subscription: { endpoint: ENDPOINT, keys: app.keys, standard: true },
        data: { alerts: { reblog: true, mention: false }, policy: "followed" },
      }),
    });
    expect(await json.json()).toMatchObject({
      standard: true,
      policy: "followed",
      alerts: { mention: false, reblog: true },
    });
  });

  it.each([
    ["no address", { "subscription[endpoint]": "" }],
    ["http", { "subscription[endpoint]": "http://relay.example/a" }],
    ["loopback", { "subscription[endpoint]": "https://127.0.0.1/a" }],
    ["private network", { "subscription[endpoint]": "https://10.0.0.8/a" }],
    ["metadata", { "subscription[endpoint]": "https://169.254.169.254/" }],
    ["password", { "subscription[endpoint]": "https://a:b@relay.example/" }],
    ["bad key", { "subscription[keys][p256dh]": "AAAA" }],
    ["bad policy", { policy: "everyone" }],
  ])("refuses a subscription with %s", async (_name, overrides) => {
    const token = await obtainAccessToken();
    const response = await call("POST", token, subscription(overrides));
    expect(response.status).toBe(422);
    expect((await call("GET", token)).status).toBe(404);
  });

  it("changes the alerts, and nothing else", async () => {
    const token = await obtainAccessToken();
    const change = { "data[alerts][follow]": "1", "data[policy]": "follower" };
    expect((await call("PUT", token, change)).status).toBe(404);
    const { id } = await subscribe(token);
    const changed = await call("PUT", token, change);
    expect(await changed.json()).toMatchObject({
      id,
      endpoint: ENDPOINT,
      policy: "follower",
      alerts: { follow: true, mention: false, favourite: false },
    });
  });

  it("keeps one subscription for each token, and one for each address", async () => {
    const [first, second] = [
      await obtainAccessToken(),
      await obtainAccessToken(),
    ];
    const before = await subscribe(first);
    const after = await subscribe(first, {
      "subscription[endpoint]": `${ENDPOINT}2`,
    });
    expect(after.id).not.toBe(before.id);
    // The same app on the same device, after a new sign-in.
    await subscribe(second, { "subscription[endpoint]": `${ENDPOINT}2` });
    expect((await call("GET", first)).status).toBe(404);
    expect(await sender().targets("mention")).toHaveLength(1);
  });

  it("deletes, and answers {} when there is nothing to delete", async () => {
    const token = await obtainAccessToken();
    await subscribe(token);
    for (let i = 0; i < 2; i += 1) {
      const response = await call("DELETE", token);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({});
    }
    expect((await call("GET", token)).status).toBe(404);
  });

  it("stores no token that a copy of the database can use", async () => {
    const token = await obtainAccessToken();
    await subscribe(token);
    const { results } = await testEnv.AUTH_DB.prepare(
      "SELECT * FROM mastodon_push_subscriptions",
    ).all();
    expect(JSON.stringify(results)).not.toContain(token);
  });

  it("gives the public key where apps look for it", async () => {
    const key = vapidPublicKey(webPush);
    const instance = await api(config)(
      new Request("https://owner.example/api/v2/instance"),
    );
    expect(await instance.json()).toMatchObject({
      configuration: { vapid: { public_key: key } },
    });
    const registered = await api(config)(
      new Request("https://owner.example/api/v1/apps", {
        method: "POST",
        body: new URLSearchParams({
          client_name: "Ice Cubes",
          redirect_uris: "icecubesapp://",
        }),
      }),
    );
    expect(await registered.json()).toMatchObject({ vapid_key: key });
  });
});

describe("pushMessage", () => {
  const read = (notification: PushNotification): Record<string, unknown> =>
    JSON.parse(pushMessage(notification, "token")) as Record<string, unknown>;

  it("has the fields that apps decode, and each digit of the id", () => {
    const message = pushMessage(like, "token");
    expect(message).toContain(`"notification_id":${like.id},`);
    expect(JSON.parse(message)).toEqual({
      notification_id: expect.any(Number),
      access_token: "token",
      preferred_locale: "en",
      notification_type: "favourite",
      title: "Alice & Bob favorited your post",
      body: "One <b>\ntwo",
    });
  });

  it("shows a content warning in place of the post", () => {
    const post = { summary: "Spoiler", content: "<p>The butler did it</p>" };
    expect(read({ ...like, type: "mention", post })).toMatchObject({
      title: "You were mentioned by Alice & Bob",
      body: "Spoiler",
    });
  });

  it("stays small, whatever the other server sends", () => {
    const post = { content: "👩‍👩‍👧‍👦".repeat(100_000), summary: 7 };
    const profile = { ...like.profile!, name: "é".repeat(100_000) };
    const message = pushMessage({ ...like, post, profile }, "t".repeat(43));
    expect(new TextEncoder().encode(message).length).toBeLessThan(2_000);
  });

  it("names an account with no profile, and shows the bio of a follower", () => {
    expect(read({ ...like, type: "follow", profile: null })).toMatchObject({
      title: "alice is now following you",
      body: "",
    });
    const profile = { ...like.profile!, summary: "<p>I like cats</p>" };
    expect(read({ ...like, type: "follow", profile })).toMatchObject({
      body: "I like cats",
    });
    expect(read({ ...like, type: "follow_request", profile })).toMatchObject({
      notification_type: "follow_request",
      body: "I like cats",
    });
  });
});

describe("createPushSender", () => {
  it.each(["true", "false"])(
    "sends what only the app can read (standard: %s)",
    async (standard) => {
      const token = await obtainAccessToken();
      const { id } = await subscribe(token, {
        "subscription[standard]": standard,
      });
      const service = createPushService();
      expect(await sender(service).send(id, like)).toEqual({
        outcome: "sent",
        host: "relay.example",
        status: 201,
      });

      const [request] = service.requests;
      expect(service.requests).toHaveLength(1);
      expect(request!.url).toBe(ENDPOINT);
      const { headers, body } = request!;
      expect(headers.get("content-encoding")).toBe(
        standard === "true" ? "aes128gcm" : "aesgcm",
      );
      expect(headers.get("ttl")).toBe("172800");
      expect(headers.get("user-agent")).toBe(USER_AGENT);
      if (standard === "false") {
        // As relays read it: two parts, and each value without padding.
        expect(headers.get("crypto-key")).toMatch(
          /^dh=[\w-]+;p256ecdsa=[\w-]+$/,
        );
      }
      const clear = new TextDecoder().decode(body);
      for (const secret of ["Alice", "two", token]) {
        expect(clear + JSON.stringify([...headers])).not.toContain(secret);
      }
      expect(JSON.parse(await app.decrypt(headers, body))).toMatchObject({
        access_token: token,
        title: "Alice & Bob favorited your post",
      });
    },
  );

  it("knows the subscriptions that want a type", async () => {
    const { id } = await subscribe(await obtainAccessToken());
    const targets = async (type: PushNotification["type"]) =>
      (await sender().targets(type)).map((target) => target.id);
    expect(await targets("favourite")).toEqual([id]);
    expect(await targets("reblog")).toEqual([]);
  });

  it("forgets the subscription when the token is revoked", async () => {
    const token = await obtainAccessToken();
    const { id } = await subscribe(token);
    await createMastodonStore(testEnv).revokeToken(await sha256Hex(token));
    expect(await sender().send(id, like)).toEqual({ outcome: "gone" });
    const count = await testEnv.AUTH_DB.prepare(
      "SELECT COUNT(*) AS n FROM mastodon_push_subscriptions",
    ).first<number>("n");
    expect(count).toBe(0);
  });

  it("sends nothing to a revoked token whose subscription is still there", async () => {
    const token = await obtainAccessToken();
    const { id } = await subscribe(token);
    await testEnv.AUTH_DB.prepare(
      "UPDATE mastodon_tokens SET revoked = 1 WHERE token_hash = ?",
    )
      .bind(await sha256Hex(token))
      .run();
    const service = createPushService();
    expect(await sender(service).send(id, like)).toEqual({ outcome: "gone" });
    expect(service.requests).toEqual([]);
  });

  it("sends nothing with another key than the app subscribed with", async () => {
    const token = await obtainAccessToken();
    const { id } = await subscribe(token);
    const other = { ...webPush, privateKey: await createVapidKey() };
    expect(await sender(createPushService(), other).send(id, like)).toEqual({
      outcome: "gone",
    });
    // The app sees that it must subscribe again.
    const response = await call(
      "GET",
      token,
      {},
      { ...config, webPush: other },
    );
    expect(response.status).toBe(404);
  });

  it.each([
    [200, "sent", 200],
    [400, "removed", 404],
    [404, "removed", 404],
    [410, "removed", 404],
    [413, "refused", 200],
    [408, "retry", 200],
    [429, "retry", 200],
    [500, "retry", 200],
    [503, "retry", 200],
  ] as const)(
    "takes %i from the push service as %s",
    async (status, outcome, afterwards) => {
      const token = await obtainAccessToken();
      const { id } = await subscribe(token);
      const result = await sender(createPushService(status)).send(id, like);
      expect(result).toMatchObject({ outcome, status });
      expect((await call("GET", token)).status).toBe(afterwards);
    },
  );

  it("follows no redirect, and tries again when no answer comes", async () => {
    const { id } = await subscribe(await obtainAccessToken());
    const urls: string[] = [];
    const answers = [
      () => Response.redirect("https://other.example/", 307),
      () => {
        throw new TypeError("network");
      },
    ];
    const push = createPushSender({
      webPush,
      env: testEnv,
      fetch: (async (input: RequestInfo | URL) => {
        urls.push(String(input));
        return answers.shift()!();
      }) as typeof fetch,
    });
    for (let i = 0; i < 2; i += 1) {
      expect(await push.send(id, like)).toEqual({
        outcome: "retry",
        host: "relay.example",
        status: 0,
      });
    }
    expect(urls).toEqual([ENDPOINT, ENDPOINT]);
  });
});
