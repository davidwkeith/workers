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

import { INTERNAL_HEADERS } from "./config.js";
import { forwardedConfig } from "./handler.js";
import { buildMastodonBackend } from "./mastodon-api.js";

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
const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
const POST_WEB = "https://friend.example/@bob/1";
const POST = `${BOB}/statuses/1`;
const AS2 = "application/activity+json; charset=utf-8";

const bob = {
  id: BOB,
  type: "Person",
  preferredUsername: "bob",
  name: "Bob",
  url: WEB,
  inbox: `${BOB}/inbox`,
};

const note = {
  id: POST,
  type: "Note",
  attributedTo: BOB,
  url: POST_WEB,
  content: "<p>Bread &amp; butter</p><p>twice</p>",
  to: [PUBLIC],
  cc: [`${BOB}/followers`],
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
  answers = { [WEB]: bob, [BOB]: bob, [POST_WEB]: note, [POST]: note };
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
    /** The signed fields of the forms that the page shows for a post. */
    postForm: async (uri = POST_WEB) => {
      const { html } = await get(uri);
      const field = (name: string) =>
        (new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "")
          .replaceAll("&quot;", '"')
          .replaceAll("&#39;", "'")
          .replaceAll("&lt;", "<")
          .replaceAll("&gt;", ">")
          .replaceAll("&amp;", "&");
      return { post: field("post"), token: field("token") };
    },
    /** Every activity in the outbox. */
    outbox: () =>
      sql((db) =>
        db
          .exec<{ json: string }>(`SELECT json FROM outbox ORDER BY seq`)
          .toArray()
          .map(({ json }) => JSON.parse(json) as Record<string, unknown>),
      ),
    /** The activities waiting to be sent to one actor. */
    waiting: () =>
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
      {
        rel: "https://w3id.org/fep/3b86/Object",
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
    expect(await page.waiting()).toEqual([]);

    const done = await page.post(await page.form());
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe(
      `/authorize_interaction?uri=${encodeURIComponent(WEB)}`,
    );
    expect(await page.waiting()).toEqual([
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
    expect(await page.waiting()).toHaveLength(1);
  });

  it("sends one Follow when two submits arrive together", async () => {
    const page = makePage();
    const form = await page.form();
    const done = await Promise.all([page.post(form), page.post(form)]);
    expect(done.map((res) => res.status)).toEqual([303, 303]);
    expect(await page.waiting()).toHaveLength(1);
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

    await page.sql((db) => {
      db.exec(`DELETE FROM blocked`);
      db.exec(`INSERT INTO blocked_server (host) VALUES ('friend.example')`);
    });
    const server = await page.get(WEB);
    expect(server.html).toContain("You block the server of this account</h1>");
    expect(server.html).not.toContain("<form");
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
  it("says that it can do nothing with a list, say", async () => {
    const list = "https://friend.example/users/bob/followers";
    answers[list] = { id: list, type: "OrderedCollection", attributedTo: BOB };
    const { response, html } = await makePage().get(list);
    expect(response.status).toBe(200);
    expect(html).toContain("<h1>Not possible here</h1>");
    expect(html).toContain(`<a href="${list}">`);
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

describe("a post from another site", () => {
  const act = (page: ReturnType<typeof makePage>, fields: object) =>
    page.post(
      { ...fields } as Record<string, string>,
      undefined,
      `${PAGE}?uri=${encodeURIComponent(POST_WEB)}`,
    );
  const reply = {
    action: "reply",
    text: "@bob@friend.example Yes!",
    visibility: "public",
  };

  it("shows the post, and does nothing before a press", async () => {
    const page = makePage();
    const { response, html } = await page.get(POST_WEB);
    expect(response.status).toBe(200);
    expect(html).toContain("<h1>Reply, like or boost?</h1>");
    expect(html).toContain("<strong>Bob</strong><br>@bob@friend.example<br>");
    expect(html).toContain(`<a href="${POST_WEB}">`);
    expect(html).toContain(
      "<blockquote>Bread &amp; butter<br>twice</blockquote>",
    );
    expect(html).toContain('value="like">Like<');
    expect(html).toContain('value="boost">Boost<');
    expect(html).toContain(">@bob@friend.example </textarea>");
    expect(await page.waiting()).toEqual([]);
    expect(await page.outbox()).toEqual([]);
  });

  it("likes the post once, and takes it back", async () => {
    const page = makePage();
    const form = await page.postForm();
    const [first] = await Promise.all([
      act(page, { ...form, action: "like" }),
      act(page, { ...form, action: "like" }),
    ]);
    expect(first.status).toBe(303);
    expect(await page.waiting()).toMatchObject([
      { to: BOB, activity: { type: "Like", object: POST, to: [BOB] } },
    ]);
    const { html } = await page.get(POST_WEB);
    expect(html).toContain("You like this post.");
    expect(html).not.toContain('value="like"');

    await act(page, { ...form, action: "unlike" });
    // The like had not left yet, so its copy is dropped.
    expect(await page.waiting()).toMatchObject([
      { to: BOB, activity: { type: "Undo", object: { type: "Like" } } },
    ]);
    expect((await page.get(POST_WEB)).html).toContain('value="like"');
  });

  it("boosts the post, and takes it back", async () => {
    const page = makePage();
    const form = await page.postForm();
    await act(page, { ...form, action: "boost" });
    expect(await page.outbox()).toMatchObject([
      {
        type: "Announce",
        object: POST,
        to: [PUBLIC],
        cc: [page.config.iris.followers, BOB],
      },
    ]);
    expect((await page.get(POST_WEB)).html).toContain("You boosted this post.");
    await act(page, { ...form, action: "unboost" });
    expect(await page.outbox()).toEqual([]);
  });

  it("sends a reply to the author", async () => {
    const page = makePage();
    const response = await act(page, { ...(await page.postForm()), ...reply });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("<h1>Your reply was sent</h1>");
    expect(html).toContain(`<a href="${POST}">`);
    const [create] = await page.outbox();
    expect(create).toMatchObject({
      type: "Create",
      to: [PUBLIC],
      object: {
        inReplyTo: POST,
        tag: [{ type: "Mention", href: BOB, name: "@bob@friend.example" }],
      },
    });
    expect((create!.object as { content: string }).content).toContain(
      `<a href="${WEB}" class="u-url mention">`,
    );
    expect(await page.waiting()).toMatchObject([{ to: BOB }]);
  });

  it("sends the same reply once, and another text from the same form too", async () => {
    const page = makePage();
    const form = await page.postForm();
    await Promise.all([
      act(page, { ...form, ...reply }),
      act(page, { ...form, ...reply }),
    ]);
    expect(await page.outbox()).toHaveLength(1);
    await act(page, { ...form, ...reply, text: "And one more" });
    expect(await page.outbox()).toHaveLength(2);
  });

  it.each([
    ["public", { to: [PUBLIC] }, ["public", "unlisted", "private", "direct"]],
    ["unlisted", { to: [], cc: [PUBLIC] }, ["unlisted", "private", "direct"]],
    ["not public", { to: [], cc: [] }, ["direct"]],
  ])(
    "offers no wider reply than a post that is %s",
    async (_name, addressing, offered) => {
      answers[POST] = answers[POST_WEB] = { ...note, ...addressing };
      const page = makePage();
      const { html } = await page.get(POST_WEB);
      expect(
        [...html.matchAll(/<option value="(\w+)"/g)].map(([, value]) => value),
      ).toEqual(offered);
      const form = await page.postForm();
      for (const visibility of ["public", "unlisted", "private", "direct"]) {
        const response = await act(page, { ...form, ...reply, visibility });
        expect(response.status).toBe(offered.includes(visibility) ? 200 : 422);
      }
      expect(await page.outbox()).toHaveLength(offered.length);
    },
  );

  it("does not boost a post that is not public", async () => {
    answers[POST] = answers[POST_WEB] = { ...note, to: [BOB], cc: [] };
    const page = makePage();
    const { html } = await page.get(POST_WEB);
    expect(html).toContain("you cannot boost it");
    expect(html).not.toContain('value="boost"');
    await act(page, { ...(await page.postForm()), action: "boost" });
    expect(await page.outbox()).toEqual([]);
  });

  it("keeps the text of a reply that it does not send", async () => {
    const page = makePage();
    const form = await page.postForm();
    const text = `<b>${"x".repeat(500)}`;
    const long = await act(page, { ...form, ...reply, text });
    expect(long.status).toBe(422);
    expect(await long.text()).toContain(`>&lt;b&gt;${"x".repeat(500)}<`);

    // A direct reply that names nobody would reach nobody.
    const lost = await act(page, {
      ...form,
      ...reply,
      text: "Hi",
      visibility: "direct",
    });
    expect(lost.status).toBe(422);
    const html = await lost.text();
    expect(html).toContain("Mention who gets this direct post");
    expect(html).toContain('<option value="direct" selected>');
    expect((await act(page, { ...form, ...reply, text: " " })).status).toBe(
      422,
    );
    expect(await page.outbox()).toEqual([]);
  });

  it("shows the text of a reply that comes too late, to copy it", async () => {
    const page = makePage();
    const form = await page.postForm();
    const text = "Yes <b>& no";
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 59 * 60_000);
    expect((await act(page, { ...form, ...reply })).status).toBe(200);
    vi.spyOn(Date, "now").mockReturnValue(now + 61 * 60_000);
    const late = await act(page, { ...form, ...reply, text });
    expect(late.status).toBe(403);
    const html = await late.text();
    expect(html).toContain(" readonly>Yes &lt;b&gt;&amp; no</textarea>");
    expect(html).not.toContain("<form");

    // Not for another site, which could put words there.
    const forged = await page.post(
      { ...reply, text },
      { "sec-fetch-site": "cross-site" },
    );
    expect(await forged.text()).not.toContain("<textarea");
    expect(await page.outbox()).toHaveLength(1);
  });

  it("shows the text of a reply when something goes wrong", async () => {
    const page = makePage();
    const form = await page.postForm();
    await page.sql((db) => db.exec(`DROP TABLE client_post`));
    const response = await act(page, { ...form, ...reply });
    expect(response.status).toBe(500);
    expect(await response.text()).toContain(
      " readonly>@bob@friend.example Yes!",
    );
  });

  it("counts a line break of the form as one character", async () => {
    const page = makePage();
    const response = await act(page, {
      ...(await page.postForm()),
      ...reply,
      text: `${"x".repeat(249)}\r\n${"x".repeat(250)}`,
    });
    expect(response.status).toBe(200);
  });

  it("hides a text with a content warning, and gives it to the reply", async () => {
    answers[POST] = answers[POST_WEB] = {
      ...note,
      sensitive: true,
      summary: "Food & <drink",
    };
    const page = makePage();
    const { html } = await page.get(POST_WEB);
    expect(html).toContain("Content warning: Food &amp;");
    expect(html).not.toContain("butter");
    await act(page, { ...(await page.postForm()), ...reply });
    expect(await page.outbox()).toMatchObject([
      { object: { sensitive: true, summary: "Food &amp;" } },
    ]);
  });

  it.each([
    [
      "this account",
      `INSERT INTO blocked (blocked_at, actor) VALUES (1, ?)`,
      BOB,
    ],
    [
      "the server of this account",
      `INSERT INTO blocked_server (host) VALUES (?)`,
      "friend.example",
    ],
  ])("does nothing when the owner blocks %s", async (what, block, value) => {
    const page = makePage();
    const form = await page.postForm();
    await page.sql((db) => db.exec(block, value));
    const { html } = await page.get(POST_WEB);
    expect(html).toContain(`<h1>You block ${what}</h1>`);
    expect(html).not.toContain("<form");
    await act(page, { ...form, action: "like" });
    await act(page, { ...form, ...reply });
    expect(await page.waiting()).toEqual([]);
    expect(await page.outbox()).toEqual([]);
  });

  it("refuses a post or a token that it did not sign", async () => {
    const page = makePage();
    const form = await page.postForm();
    const follow = await page.form();
    for (const fields of [
      { ...form, post: form.post.replace("statuses/1", "statuses/2") },
      { ...form, token: follow.token },
      { post: BOB, token: follow.token },
      { actor: form.post, token: form.token },
    ]) {
      const response = await act(page, { ...fields, action: "like" });
      expect(response.status).toBe(403);
    }
    expect(await page.waiting()).toEqual([]);
  });

  it("does nothing for an action that it does not know", async () => {
    const page = makePage();
    const form = await page.postForm();
    for (const action of ["", "constructor"]) {
      expect((await act(page, { ...form, action })).status).toBe(500);
    }
    expect(await page.waiting()).toEqual([]);
  });

  it("believes a server only about its own accounts", async () => {
    answers[POST] = answers[POST_WEB] = {
      ...note,
      attributedTo: "https://bank.example/users/ceo",
    };
    const { html } = await makePage().get(POST_WEB);
    expect(html).toContain("<h1>Not possible here</h1>");
    expect(html).not.toContain("<form");
  });

  it("says when it cannot read the author", async () => {
    delete answers[BOB];
    const { response } = await makePage().get(POST_WEB);
    expect(response.status).toBe(502);
  });
});

describe("the owner's own post on another site", () => {
  type Input = Parameters<
    NonNullable<ReturnType<typeof buildMastodonBackend>["publishStatus"]>
  >[0];

  /** A page, and a post that the owner sent from an app. */
  const withPost = async (input: Input) => {
    const page = makePage();
    const { publishStatus } = buildMastodonBackend({
      config: page.config,
      actor: testEnv.ACTOR,
    });
    const sent = await publishStatus!(input);
    if ("refused" in sent) throw new Error(sent.message);
    const { id } = sent.activity.object as { id: string };
    const act = async (fields: Record<string, string>) =>
      page.post(
        { ...(await page.postForm(id)), ...fields },
        undefined,
        `${PAGE}?uri=${encodeURIComponent(id)}`,
      );
    return { ...page, id, act };
  };

  it("replies to it, likes it and boosts it", async () => {
    const page = await withPost({ status: "Hello" });
    const { html } = await page.get(page.id);
    expect(html).toContain("<h1>Reply, like or boost?</h1>");
    expect(html).toContain("<blockquote>Hello</blockquote>");
    // Nobody to mention.
    expect(html).toContain(" required></textarea>");
    expect(requests).toEqual([]);

    const reply = { action: "reply", text: "And more", visibility: "public" };
    expect((await page.act(reply)).status).toBe(200);
    const [, create] = await page.outbox();
    expect(create).toMatchObject({
      to: [PUBLIC],
      cc: [page.config.iris.followers],
      object: { inReplyTo: page.id },
    });

    await page.act({ action: "like" });
    await page.act({ action: "boost" });
    const after = await page.get(page.id);
    expect(after.html).toContain("You like this post.");
    expect(after.html).toContain("You boosted this post.");
    // The owner is told nothing.
    expect(await page.waiting()).toEqual([]);
  });

  it("starts a reply with the people in the post", async () => {
    answers[
      "https://friend.example/.well-known/webfinger?resource=acct%3Abob%40friend.example"
    ] = () =>
      Response.json({
        links: [{ rel: "self", type: "application/activity+json", href: BOB }],
      });
    const page = await withPost({
      status: "@bob@friend.example Hi",
      visibility: "direct",
    });
    const { html } = await page.get(page.id);
    expect(html).toContain(" required>@bob@friend.example </textarea>");
    const text = "@bob@friend.example One more";
    const reply = { action: "reply", text, visibility: "direct" };
    expect((await page.act(reply)).status).toBe(200);
    expect((await page.outbox())[1]).toMatchObject({ to: [BOB], cc: [] });
  });

  it("keeps a reply to a followers-only post from the public", async () => {
    const page = await withPost({ status: "Psst", visibility: "private" });
    const { html } = await page.get(page.id);
    expect(html).toContain("you cannot boost it");
    expect(html).not.toContain('value="public"');
    const reply = { action: "reply", text: "Psst again" };
    expect((await page.act({ ...reply, visibility: "public" })).status).toBe(
      422,
    );
    expect((await page.act({ ...reply, visibility: "private" })).status).toBe(
      200,
    );
    expect((await page.outbox())[1]).toMatchObject({
      to: [page.config.iris.followers],
    });
  });

  /** Publish `input` as the site itself does, and give the id of its post. */
  const publish = async (
    page: ReturnType<typeof makePage>,
    input: Record<string, unknown>,
  ) => {
    const { config } = page;
    const response = await testEnv.ACTOR.get(
      testEnv.ACTOR.idFromName(config.iris.id),
    ).fetch(
      new Request(config.iris.outbox, {
        method: "POST",
        headers: {
          "content-type": "application/activity+json",
          [INTERNAL_HEADERS.config]: JSON.stringify(forwardedConfig(config)),
          [INTERNAL_HEADERS.internal]: "1",
          [INTERNAL_HEADERS.publish]: "1",
        },
        body: JSON.stringify(input),
      }),
    );
    expect(response.status).toBeLessThan(300);
    const { object } = (await page.outbox()).at(-1) as {
      object: { id: string };
    };
    return object.id;
  };

  it.each(["Note", "Article", "Question", "Event", "Image", "Audio", "Video"])(
    "offers everything for a public %s without addressing of its own",
    async (type) => {
      const page = makePage();
      const id = await publish(page, { type, content: "x" });
      const { html } = await page.get(id);
      expect(html).toContain('value="boost"');
      expect(html).toContain('<option value="public">');
    },
  );

  it("shows the last version, by its web address too, until it is deleted", async () => {
    const page = makePage();
    const url = `${BASE}/notes/1`;
    const id = await publish(page, { type: "Note", content: "Old", url });
    const object = { id, type: "Note", content: "New", url };
    await publish(page, { type: "Update", object });
    for (const address of [id, url]) {
      const { html } = await page.get(address);
      expect(html).toContain("<blockquote>New</blockquote>");
      // The edit has no addressing.
      expect(html).toContain('value="boost"');
    }
    await publish(page, { type: "Delete", object: id });
    const { html } = await page.get(id);
    expect(html).toContain("<h1>This is your own site</h1>");
  });

  it("says that this site failed when it cannot read its own post", async () => {
    const page = makePage({
      actor: {
        idFromName: () => testEnv.ACTOR.idFromName("x"),
        get: () => ({ fetch: async () => new Response(null, { status: 500 }) }),
      } as unknown as RemoteInteractionOptions["actor"],
    });
    const { response, html } = await page.get(`${BASE}/notes/1`);
    expect(response.status).toBe(500);
    expect(html).not.toContain("other server");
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
    expect(await page.waiting()).toEqual([]);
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
    expect(await page.waiting()).toEqual([]);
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
