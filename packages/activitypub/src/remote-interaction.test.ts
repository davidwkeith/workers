import { env, runInDurableObject } from "cloudflare:test";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  createRemoteInteraction,
  remoteInteractionLinks,
  resolveConfig,
  type ActivityPubEnv,
  type RemoteInteractionOptions,
} from "./index.js";

/**
 * The page another fediverse site opens here, driven through the real Durable
 * Object with a stubbed outbound `fetch`.
 */

const testEnv = env as unknown as ActivityPubEnv;
const BASE = "https://home.example";
const PAGE = `${BASE}/authorize_interaction`;
// Not `remote.example`: `object.test.ts` counts the log lines for that host, and
// the alarm of an actor in this file can log a failed delivery at that moment.
const WEB = "https://friend.example/@bob";
const BOB = "https://friend.example/users/bob";
const AS2 = "application/activity+json; charset=utf-8";

const bob = {
  id: BOB,
  type: "Person",
  preferredUsername: "bob",
  name: "Bob",
  url: WEB,
  inbox: `${BOB}/inbox`,
};

type Answer = object | (() => Response);

let answers: Record<string, Answer>;
let requests: Request[];
let privateKeyPem: string;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = (await crypto.subtle.exportKey(
    "pkcs8",
    pair.privateKey,
  )) as ArrayBuffer;
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`;
});

beforeEach(() => {
  requests = [];
  answers = { [WEB]: bob, [BOB]: bob };
});

afterEach(() => {
  vi.restoreAllMocks();
});

const peers = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as RequestInfo, init);
  requests.push(request);
  const answer = answers[request.url];
  if (!answer) return new Response("not found", { status: 404 });
  return typeof answer === "function"
    ? answer()
    : new Response(JSON.stringify(answer), {
        headers: { "content-type": AS2 },
      });
}) as typeof fetch;

function makePage(overrides: Partial<RemoteInteractionOptions> = {}) {
  const config = resolveConfig({
    baseUrl: BASE,
    actor: { username: `kim-${crypto.randomUUID().slice(0, 8)}` },
    publicKeyPem: "PUBLIC-PEM",
    privateKeyPem,
    fetch: peers,
  });
  const handler = createRemoteInteraction({
    config,
    actor: testEnv.ACTOR,
    signingKey: "test-key",
    authenticateOwner: async () => true,
    ...overrides,
  });
  const sql = <T>(run: (sql: SqlStorage) => T) =>
    runInDurableObject(
      testEnv.ACTOR.get(testEnv.ACTOR.idFromName(config.iris.id)),
      (_instance, state) => run(state.storage.sql),
    );
  const get = async (uri: string, param = "uri") => {
    const response = await handler(
      new Request(`${PAGE}?${param}=${encodeURIComponent(uri)}`),
    );
    return { response, html: await response.text() };
  };
  return {
    config,
    handler,
    get,
    sql,
    post: (
      fields: Record<string, string>,
      headers: Record<string, string> = {
        origin: BASE,
        "sec-fetch-site": "same-origin",
      },
      url = `${PAGE}?uri=${encodeURIComponent(WEB)}`,
    ) =>
      handler(
        new Request(url, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            ...headers,
          },
          body: new URLSearchParams(fields).toString(),
        }),
      ),
    /** The fields of the form that the page shows for `uri`. */
    form: async (uri = WEB) => {
      const { html } = await get(uri);
      const field = (name: string) =>
        new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";
      return { actor: field("actor"), token: field("token") };
    },
    /** The `Follow`s waiting to be sent. */
    follows: () =>
      sql((db) =>
        db
          .exec<{ actor: string; json: string }>(
            `SELECT actor, json FROM pending_accept WHERE kind = 'deliver'`,
          )
          .toArray()
          .map(({ actor, json }) => ({
            to: actor,
            activity: JSON.parse(json) as Record<string, unknown>,
          })),
      ),
  };
}

describe("remoteInteractionLinks", () => {
  it("gives the templates that other sites look for", () => {
    expect(remoteInteractionLinks(PAGE)).toEqual([
      {
        rel: "http://ostatus.org/schema/1.0/subscribe",
        template: `${PAGE}?uri={uri}`,
      },
      {
        rel: "https://w3id.org/fep/3b86/Follow",
        template: `${PAGE}?uri={object}`,
      },
    ]);
  });
});

describe("following an account from another site", () => {
  it("shows the account, and follows it only after the owner's press", async () => {
    const page = makePage();
    const { response, html } = await page.get(WEB);
    expect(response.status).toBe(200);
    expect(html).toContain("<h1>Follow this account?</h1>");
    expect(html).toContain("<strong>Bob</strong>");
    expect(html).toContain("@bob@friend.example");
    expect(html).toContain(`<a href="${WEB}">`);
    expect(await page.follows()).toEqual([]);

    const done = await page.post(await page.form());
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe(
      `/authorize_interaction?uri=${encodeURIComponent(WEB)}`,
    );
    expect(await page.follows()).toEqual([
      {
        to: BOB,
        activity: expect.objectContaining({
          type: "Follow",
          actor: page.config.iris.id,
          object: BOB,
        }) as unknown,
      },
    ]);

    const after = await page.get(WEB);
    expect(after.html).toContain("<h1>Follow request sent</h1>");
    expect(after.html).not.toContain("<form");
  });

  it("lets the page that waits see the answer, without the other server", async () => {
    const page = makePage();
    const check = async () => {
      const response = await page.handler(
        new Request(
          `${PAGE}?uri=${encodeURIComponent(WEB)}&check=${encodeURIComponent(BOB)}`,
        ),
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      return response.json();
    };
    await page.post(await page.form());
    const { html, response } = await page.get(WEB);
    expect(html).toContain(`data-account="${BOB}"`);
    const nonce = /<script type="module" nonce="([^"]+)">/.exec(html)?.[1];
    expect(nonce).toBeTruthy();
    expect(response.headers.get("content-security-policy")).toContain(
      `script-src 'nonce-${nonce}'; connect-src 'self'`,
    );

    requests = [];
    expect(await check()).toEqual({ following: false, requested: true });
    await page.sql((db) =>
      db.exec(`UPDATE following SET state = 'accepted' WHERE actor = ?`, BOB),
    );
    expect(await check()).toEqual({ following: true, requested: false });
    await page.sql((db) =>
      db.exec(`DELETE FROM following WHERE actor = ?`, BOB),
    );
    expect(await check()).toEqual({ following: false, requested: false });
    expect(requests).toEqual([]);
  });

  describe("the script of the page that waits", () => {
    const waiting = { following: false, requested: true };

    /** Run it on a stand-in for the page, with these answers to its checks. */
    const run = async (
      replies: (object | "offline" | "error" | "sign-in page")[],
      hidden = false,
    ) => {
      const page = makePage();
      await page.post(await page.form());
      const { html } = await page.get(WEB);
      const start = html.indexOf(">", html.indexOf("<script")) + 1;
      const script = html.slice(start, html.indexOf("</script>"));
      const heading = { textContent: "Follow request sent" };
      const answer = {
        textContent: "It now waits",
        dataset: { account: BOB, host: "friend.example" },
      };
      const document = {
        title: "Follow request sent",
        hidden,
        getElementById: () => answer,
        querySelector: () => heading,
        addEventListener: vi.fn((_type: string, shown: () => void) => {
          expect(asked).toEqual([]);
          document.hidden = false;
          shown();
        }),
      };
      const waits: number[] = [];
      const asked: string[] = [];
      await (new Function(
        "document",
        "location",
        "setTimeout",
        "fetch",
        `return (async () => {${script}})();`,
      )(
        document,
        { href: `${PAGE}?uri=${encodeURIComponent(WEB)}` },
        (done: () => void, ms: number) => {
          waits.push(ms);
          // Not in `fetch`: the script goes on after an error there.
          if (waits.length > 10) throw new Error("the script does not end");
          done();
        },
        async (url: URL) => {
          asked.push(url.href);
          const reply = replies.shift() ?? "offline";
          if (reply === "offline") throw new TypeError("offline");
          if (reply === "error") return new Response("", { status: 500 });
          if (reply === "sign-in page") return new Response("<!doctype html>");
          return Response.json(reply);
        },
      ) as Promise<void>);
      expect(replies).toEqual([]);
      return { document, heading, answer, waits, asked };
    };

    it("shows that the follow was accepted", async () => {
      const { document, heading, answer, waits, asked } = await run([
        waiting,
        waiting,
        { following: true, requested: false },
      ]);
      expect(document.title).toBe("You follow this account");
      expect(heading.textContent).toBe(document.title);
      expect(answer.textContent).toBe("friend.example accepted your follow.");
      expect(waits).toEqual([1000, 1500, 2250]);
      expect(new URL(asked[0]!).searchParams.get("check")).toBe(BOB);
      expect(new URL(asked[0]!).searchParams.get("uri")).toBe(WEB);
    });

    it("shows that the follow is gone, and does not claim why", async () => {
      const { document, heading, answer } = await run([
        { following: false, requested: false },
      ]);
      expect(document.title).toBe("The follow no longer waits");
      expect(heading.textContent).toBe(document.title);
      expect(answer.textContent).toContain("may have refused it");
    });

    it("goes on after a check that failed", async () => {
      const { document } = await run([
        "offline",
        "error",
        "sign-in page",
        { following: true, requested: false },
      ]);
      expect(document.title).toBe("You follow this account");
    });

    it("does not ask while the page is hidden", async () => {
      const { document } = await run(
        [{ following: true, requested: false }],
        true,
      );
      expect(document.addEventListener).toHaveBeenCalledOnce();
      expect(document.title).toBe("You follow this account");
    });
  });

  it("runs no script on a page that waits for nothing", async () => {
    const { html, response } = await makePage().get(WEB);
    expect(html).not.toContain("<script");
    expect(response.headers.get("content-security-policy")).not.toContain(
      "script-src",
    );
  });

  it("tells only the owner the state of a follow", async () => {
    const page = makePage({
      authenticateOwner: async () => new Response("sign in", { status: 401 }),
    });
    const response = await page.handler(
      new Request(`${PAGE}?check=${encodeURIComponent(BOB)}`),
    );
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("sign in");
  });

  it("sends one Follow when the form is sent twice", async () => {
    const page = makePage();
    const form = await page.form();
    await page.post(form);
    expect((await page.post(form)).status).toBe(303);
    expect(await page.follows()).toHaveLength(1);
  });

  it("sends one Follow when two submits arrive together", async () => {
    const page = makePage();
    const form = await page.form();
    const done = await Promise.all([page.post(form), page.post(form)]);
    expect(done.map((res) => res.status)).toEqual([303, 303]);
    expect(await page.follows()).toHaveLength(1);
  });

  it("offers no follow when it cannot read the owner's state", async () => {
    const broken = {
      idFromName: () => "id",
      get: () => ({ fetch: async () => new Response(null, { status: 500 }) }),
    } as unknown as typeof testEnv.ACTOR;
    const { response, html } = await makePage({ actor: broken }).get(WEB);
    expect(response.status).toBe(500);
    expect(html).not.toContain("<form");
  });

  it("signs its requests, for servers in authorized-fetch mode", async () => {
    const page = makePage();
    await page.get(WEB);
    expect(requests.map((r) => r.url)).toEqual([WEB, BOB]);
    for (const request of requests) {
      expect(request.headers.get("signature")).toContain(
        `keyId="${page.config.iris.keyId}"`,
      );
      expect(request.headers.get("user-agent")).toBe(page.config.userAgent);
    }
  });

  it.each([
    ["uri", "acct:bob@friend.example"],
    ["uri", "@bob@friend.example"],
    ["acct", "bob@friend.example"],
  ])("takes a handle: %s=%s", async (param, value) => {
    answers[
      "https://friend.example/.well-known/webfinger?resource=acct%3Abob%40friend.example"
    ] = {
      links: [{ rel: "self", type: "application/activity+json", href: BOB }],
    };
    const { html } = await makePage().get(value, param);
    expect(html).toContain(`name="actor" value="${BOB}"`);
  });

  it("says when the account approves its followers", async () => {
    answers[BOB] = { ...bob, manuallyApprovesFollowers: true };
    const page = makePage();
    expect((await page.get(WEB)).html).toContain("approves each follower");
    await page.post(await page.form());
    expect((await page.get(WEB)).html).toContain("A person must approve it");
  });

  it("offers no follow for an account that is followed or blocked", async () => {
    const page = makePage();
    await page.get(WEB);
    await page.sql((db) =>
      db.exec(
        `INSERT INTO following (actor, state, added_at) VALUES (?, 'accepted', 1)`,
        BOB,
      ),
    );
    const followed = await page.get(WEB);
    expect(followed.html).toContain("<h1>You follow this account</h1>");
    expect(followed.html).not.toContain("<form");

    await page.sql((db) => {
      db.exec(`DELETE FROM following`);
      db.exec(`INSERT INTO blocked (actor, blocked_at) VALUES (?, 1)`, BOB);
    });
    const blocked = await page.get(WEB);
    expect(blocked.html).toContain("<h1>You block this account</h1>");
    expect(blocked.html).not.toContain("<form");
  });
});

describe("an account that moved", () => {
  const NEW = "https://new.example/users/bob";
  const moved = { ...bob, movedTo: NEW };
  const next = { ...bob, id: NEW, url: NEW, inbox: `${NEW}/inbox` };

  it("shows the new account when it names the old one", async () => {
    answers = {
      [WEB]: moved,
      [BOB]: moved,
      [NEW]: { ...next, alsoKnownAs: [BOB] },
    };
    const { html } = await makePage().get(WEB);
    expect(html).toContain(`name="actor" value="${NEW}"`);
    expect(html).toContain("@bob@friend.example moved to this account");
  });

  it("offers no follow when the owner blocks the old account", async () => {
    answers = {
      [WEB]: moved,
      [BOB]: moved,
      [NEW]: { ...next, alsoKnownAs: [BOB] },
    };
    const page = makePage();
    await page.get(WEB);
    await page.sql((db) =>
      db.exec(`INSERT INTO blocked (actor, blocked_at) VALUES (?, 1)`, BOB),
    );
    const { html } = await page.get(WEB);
    expect(html).toContain("<h1>You block this account</h1>");
    expect(html).toContain("You block its old address, @bob@friend.example");
    expect(html).not.toContain("<form");
  });

  it("shows the old account when the new one does not", async () => {
    answers = { [WEB]: moved, [BOB]: moved, [NEW]: next };
    const { html } = await makePage().get(WEB);
    expect(html).toContain(`name="actor" value="${BOB}"`);
  });
});

describe("what is not an account to follow", () => {
  it("says that it cannot act on a post yet", async () => {
    const post = "https://friend.example/users/bob/statuses/1";
    answers[post] = { id: post, type: "Note", attributedTo: BOB };
    const { response, html } = await makePage().get(post);
    expect(response.status).toBe(200);
    expect(html).toContain("<h1>Not possible here yet</h1>");
    expect(html).toContain(`<a href="${post}">`);
    expect(html).not.toContain("<form");
  });

  it.each([`${BASE}/users/kim`, "acct:kim@home.example", "@kim@HOME.example"])(
    "fetches nothing for an address on this site: %s",
    async (uri) => {
      const { html } = await makePage().get(uri);
      expect(html).toContain("<h1>This is your own site</h1>");
      expect(requests).toEqual([]);
    },
  );

  it("answers 400 with no address", async () => {
    expect((await makePage().get("")).response.status).toBe(400);
  });

  it.each([
    ["an http address", "http://friend.example/users/bob"],
    ["a private address", "https://127.0.0.1/users/bob"],
    ["another scheme", "javascript:alert(1)"],
    ["text", "not an address"],
  ])("fetches nothing for %s", async (_name, uri) => {
    const { response } = await makePage().get(uri);
    expect(response.status).toBe(502);
    expect(requests).toEqual([]);
  });

  it.each<[string, Record<string, Answer>]>([
    ["no answer", {}],
    [
      "a redirect to a private address",
      {
        [WEB]: () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://10.0.0.1/" },
          }),
      },
    ],
    [
      "a web page",
      {
        [WEB]: () =>
          new Response("<html>", { headers: { "content-type": "text/html" } }),
      },
    ],
    [
      "an uploaded file",
      {
        [WEB]: () =>
          new Response(JSON.stringify({ ...bob, id: WEB }), {
            headers: { "content-type": "application/json" },
          }),
      },
    ],
    [
      "another server's id",
      { [WEB]: { ...bob, id: "https://bank.example/u" } },
    ],
    [
      "an id whose own document has another id",
      { [WEB]: bob, [BOB]: { ...bob, id: "https://friend.example/users/eve" } },
    ],
  ])("shows no account for %s", async (_name, given) => {
    answers = given;
    const { response, html } = await makePage().get(WEB);
    expect(response.status).toBe(502);
    expect(html).not.toContain("<form");
  });
});

describe("safety", () => {
  it("does nothing for anyone but the owner", async () => {
    const signIn = () =>
      Promise.resolve(Response.redirect(`${BASE}/sign-in`, 302));
    const page = makePage({ authenticateOwner: signIn });
    expect((await page.get(WEB)).response.status).toBe(302);
    // A good token does not replace the sign-in.
    const form = await makePage().form();
    requests = [];
    expect((await page.post(form)).status).toBe(302);
    expect(requests).toEqual([]);
    expect(await page.follows()).toEqual([]);
  });

  it("does not take another truthy value for `true`", async () => {
    const page = makePage({
      authenticateOwner: (async () => ({ email: "" })) as never,
    });
    expect((await page.get(WEB)).response.status).toBe(403);
    expect(requests).toEqual([]);
  });

  it("refuses a form that another site sends, or with a bad token", async () => {
    const page = makePage();
    const form = await page.form();
    const same = { origin: BASE, "sec-fetch-site": "same-origin" };
    const refused: [Record<string, string>, Record<string, string>][] = [
      [form, { origin: "https://evil.example" }],
      [form, { origin: "null" }],
      [form, { "sec-fetch-site": "cross-site" }],
      [form, { "sec-fetch-site": "same-site" }],
      [{ actor: form.actor, token: "" }, same],
      [{ actor: form.actor, token: `${form.token}0` }, same],
      // The token is for one account only.
      [{ actor: "https://evil.example/u", token: form.token }, same],
      [{}, same],
    ];
    for (const [fields, headers] of refused) {
      expect((await page.post(fields, headers)).status).toBe(403);
    }
    // Another actor's page made this one, with the same key.
    expect((await page.post(await makePage().form(), same)).status).toBe(403);
    const later = Date.now() + 16 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect((await page.post(form, same)).status).toBe(403);
    expect(await page.follows()).toEqual([]);
  });

  it("accepts the form from a browser that sends neither header", async () => {
    const page = makePage();
    expect((await page.post(await page.form(), {})).status).toBe(303);
  });

  it("never redirects to another host", async () => {
    const page = makePage();
    const done = await page.post(
      await page.form(),
      {},
      `${BASE}//evil.example/x?uri=1`,
    );
    expect(done.headers.get("location")).toBe("/evil.example/x?uri=1");
  });

  it("cannot be framed or cached, and escapes remote text", async () => {
    answers[BOB] = {
      ...bob,
      name: "<img src=x>\u202egnp.exe\n",
      preferredUsername: `b"><script>`,
      url: "javascript:alert(1)",
    };
    const { response, html } = await makePage().get(WEB);
    expect(html).toContain("<strong>&lt;img src=x&gt;gnp.exe</strong>");
    expect(html).not.toMatch(/<img|<script|javascript:/);
    expect(html).toContain(`<a href="${BOB}">`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const csp = response.headers.get("content-security-policy");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self'");
    // `no-referrer` would make browsers send `Origin: null` with the form.
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("does not take another server's document for this one's after a redirect", async () => {
    const out = "https://bank.example/out?to=evil";
    const evil = "https://evil.example/actor";
    answers = {
      [out]: () =>
        new Response(null, { status: 302, headers: { location: evil } }),
      [evil]: { ...bob, id: out, preferredUsername: "ceo" },
    };
    const { response, html } = await makePage().get(out);
    expect(response.status).toBe(502);
    expect(html).not.toContain("<form");
  });

  it("follows a redirect to the server that owns the id", async () => {
    const short = "https://short.example/@bob";
    answers[short] = () =>
      new Response(null, { status: 302, headers: { location: WEB } });
    const { html } = await makePage().get(short);
    expect(html).toContain(`name="actor" value="${BOB}"`);
  });

  it.each([
    ["alice@bank.example", BOB, "@bob@friend.example"],
    ["alice @bank", BOB, "@bob@friend.example"],
    ["", "https://friend.example/@bob", "@bob@friend.example"],
    [
      "a@b",
      "https://friend.example/x@bank.example",
      "@friend.example@friend.example",
    ],
  ])(
    "shows no false host in the handle: %j at %s",
    async (preferredUsername, id, handle) => {
      answers[id] = { ...bob, id, name: "", preferredUsername };
      const { html } = await makePage().get(id);
      expect(html).toContain(`<strong>${handle}</strong><br>${handle}<br>`);
    },
  );

  it("percent-encodes the addresses it shows", async () => {
    answers[BOB] = { ...bob, url: "https://friend.example/\u202egnp" };
    const { html } = await makePage().get(WEB);
    expect(html).toContain("https://friend.example/%E2%80%AEgnp</a>");
    expect(html).not.toContain("\u202e");
  });

  it("answers only GET and POST", async () => {
    const res = await makePage().handler(new Request(PAGE, { method: "PUT" }));
    expect(res.status).toBe(405);
  });

  it("does not start without a signing key", () => {
    expect(() => makePage({ signingKey: "" })).toThrow(/signingKey/);
  });
});
