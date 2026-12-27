import { env as testEnv } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import {
  createStandardSite,
  documentRkey,
  StandardSiteLogEvent,
  syncStandardSite,
  type StandardDocument,
  type StandardSiteConfig,
  type StandardSiteEnv,
  type StandardSiteHandler,
  type SyncResult,
} from "./index.js";
import { ISSUER, OWNER, PDS, STRANGER, TestAccount } from "./test-account.js";

const env: StandardSiteEnv = {
  ...(testEnv as unknown as StandardSiteEnv),
  TOKEN_SIGNING_KEY: "a test secret",
};
const SITE = "https://site.example";
const PAGE = "/standard-site";
const PUT = `${PDS}/xrpc/com.atproto.repo.putRecord`;
const DELETE = `${PDS}/xrpc/com.atproto.repo.deleteRecord`;
const DOCUMENTS = "site.standard.document/";
const RKEY = "3lwafzkjqm25s";
const PUBLICATION = `site.standard.publication/${RKEY}`;

const article = (
  name: string,
  change: Partial<StandardDocument> = {},
): StandardDocument => ({
  path: `/posts/${name}`,
  title: name,
  publishedAt: "2026-12-26T10:00:00Z",
  ...change,
});
const idOf = (document: StandardDocument, rkey = RKEY): string =>
  `${DOCUMENTS}${documentRkey({ rkey }, document)}`;

class Fixture {
  clock = Date.UTC(2027, 0, 1);
  isOwner = true;
  readonly events: { event: string; fields?: Record<string, unknown> }[] = [];
  readonly account: TestAccount;
  readonly config: StandardSiteConfig;
  readonly handler: StandardSiteHandler;
  cookie = "";

  constructor(change: Partial<StandardSiteConfig> = {}) {
    const log = (event: string, fields?: Record<string, unknown>): void => {
      this.events.push({ event, ...(fields ? { fields } : {}) });
    };
    const now = (): number => this.clock;
    this.account = new TestAccount(async (clientId) => {
      const response = await this.handler(new Request(clientId), env);
      return (await response.json()) as Record<string, unknown>;
    }, now);
    this.config = {
      publication: {
        did: OWNER,
        rkey: RKEY,
        url: SITE,
        name: "A site",
      },
      authenticateOwner: async () =>
        this.isOwner || new Response("Sign in", { status: 403 }),
      fetch: this.account.fetch,
      now,
      logger: { debug: log, info: log, warn: log, error: log },
      ...change,
    };
    this.handler = createStandardSite(this.config);
  }

  async send(url: string, init: RequestInit = {}): Promise<Response> {
    const response = await this.handler(
      new Request(new URL(url, SITE), {
        ...init,
        headers: {
          ...(this.cookie ? { cookie: this.cookie } : {}),
          ...(init.headers as Record<string, string>),
        },
      }),
      env,
    );
    const cookie = response.headers.get("set-cookie");
    if (cookie) this.cookie = cookie.split(";")[0]!;
    return response;
  }

  act(action: string, origin = SITE): Promise<Response> {
    return this.send(this.config.ownerUrl ?? PAGE, {
      method: "POST",
      headers: { origin },
      body: new URLSearchParams({ action }),
    });
  }

  /** Press Connect. Gives the address at the account's server. */
  async start(): Promise<string> {
    const response = await this.act("connect");
    const href = /<a href="([^"]+)"/.exec(await response.text())?.[1];
    if (!href) throw new Error(`no link: ${response.status}`);
    return href.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  }

  async connect(): Promise<Response> {
    return this.send(this.account.approve(await this.start()).href);
  }

  page(): Promise<string> {
    return this.send(PAGE).then((r) => r.text());
  }

  sync(...documents: StandardDocument[]): Promise<SyncResult> {
    return syncStandardSite(this.config, env, documents);
  }

  documents(): string[] {
    return [...this.account.records.keys()]
      .filter((id) => id.startsWith(DOCUMENTS))
      .sort();
  }
}

/** The environment, with something that happens just before one statement. */
function interrupt(
  statement: string,
  before: () => Promise<unknown>,
): StandardSiteEnv {
  let done = false;
  const prepare = (sql: string): D1PreparedStatement => {
    const prepared = env.AUTH_DB.prepare(sql);
    if (!sql.includes(statement)) return prepared;
    const bind = (...values: unknown[]): unknown => {
      const bound = prepared.bind(...values);
      const once =
        <T>(call: () => Promise<T>) =>
        async (): Promise<T> => {
          if (!done) {
            done = true;
            await before();
          }
          return call();
        };
      return {
        all: once(() => bound.all()),
        first: once(() => bound.first()),
        run: once(() => bound.run()),
      };
    };
    return { bind } as unknown as D1PreparedStatement;
  };
  const batch = env.AUTH_DB.batch.bind(env.AUTH_DB);
  return { ...env, AUTH_DB: { prepare, batch } as unknown as D1Database };
}
const refusal = (): Response =>
  Response.json({ error: "InvalidRequest" }, { status: 400 });

let f: Fixture;

beforeEach(async () => {
  for (const table of ["clients", "pending", "connections", "records"]) {
    await env.AUTH_DB.prepare(`DELETE FROM standard_site_${table}`)
      .run()
      .catch(() => undefined);
  }
  f = new Fixture();
});

describe("public addresses", () => {
  it("verifies the publication", async () => {
    const response = await f.send("/.well-known/site.standard.publication");
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).toBe(`at://${OWNER}/${PUBLICATION}`);
  });

  it("describes a client that asks for two record types only", async () => {
    const read = async (): Promise<Record<string, unknown>> =>
      (await f.send("/standard-site/client-metadata.json")).json();
    const metadata = await read();
    expect(metadata).toMatchObject({
      client_id: `${SITE}/standard-site/client-metadata.json`,
      redirect_uris: [`${SITE}/standard-site/callback`],
      scope:
        "atproto repo:site.standard.publication repo:site.standard.document",
      token_endpoint_auth_method: "private_key_jwt",
      dpop_bound_access_tokens: true,
    });
    expect(JSON.stringify(metadata)).not.toContain('"d"');
    // Servers tie the connection to this key.
    expect(await read()).toEqual(metadata);
  });

  it("makes one client key when two requests come at the same time", async () => {
    const [a, b] = await Promise.all(
      [0, 1].map(async () =>
        (await f.send("/standard-site/client-metadata.json")).text(),
      ),
    );
    expect(a).toBe(b);
  });

  it("answers other methods and paths", async () => {
    const post = { method: "POST" };
    for (const path of [
      "/.well-known/site.standard.publication",
      "/standard-site/client-metadata.json",
      "/standard-site/callback",
    ]) {
      expect((await f.send(path, post)).status).toBe(405);
    }
    expect((await f.send(PAGE, { method: "PUT" })).status).toBe(405);
    expect((await f.send("/standard-site/other")).status).toBe(404);
  });
});

describe("the owner's page", () => {
  it("is for the owner only", async () => {
    f.isOwner = false;
    expect((await f.send(PAGE)).status).toBe(403);
    expect((await f.act("connect")).status).toBe(403);
    expect(f.account.requests).toEqual([]);
  });

  it("refuses a form of another site", async () => {
    await f.connect();
    const response = await f.act("disconnect", "https://evil.example");
    expect(response.status).toBe(403);
    expect(await f.page()).toContain("Connected since");
  });

  it("refuses an unknown action and a body that is too large", async () => {
    expect((await f.act("other")).status).toBe(400);
    expect((await f.act("x".repeat(2000))).status).toBe(413);
  });

  it("can be at the address that the owner's sign-in guards", async () => {
    const ownerUrl = `${SITE}/auth/login?flow=standard-site`;
    f = new Fixture({ ownerUrl });
    const response = await f.send(PAGE);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(ownerUrl);
    expect((await f.connect()).headers.get("location")).toBe(ownerUrl);
    expect((await f.account.sessions).length).toBe(1);
  });

  it("connects the account", async () => {
    expect(await f.page()).toContain("No account is connected");
    const response = await f.connect();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${SITE}${PAGE}`);
    expect(await f.page()).toContain("The next scheduled run writes");
    // Connecting writes nothing.
    expect(f.account.records.size).toBe(0);
  });

  it("stores no token or private key as text", async () => {
    await f.start();
    await f.connect();
    const dump: string[] = [];
    for (const table of ["clients", "pending", "connections"]) {
      const { results } = await env.AUTH_DB.prepare(
        `SELECT * FROM standard_site_${table}`,
      ).all();
      expect(results).toHaveLength(1);
      dump.push(JSON.stringify(results));
    }
    const [session] = f.account.sessions;
    expect(dump.join()).not.toContain(session!.refreshToken);
    expect(dump.join()).not.toContain(session!.access.token);
    expect(dump.join()).not.toMatch(/"d\\?"|codeVerifier|dpopKey/);
  });
});

describe("the callback", () => {
  const error = (response: Response): string | null =>
    new URL(response.headers.get("location")!).searchParams.get(
      "standard_site_error",
    );

  it("refuses another account, and gives its access back", async () => {
    f.account.approver = STRANGER;
    expect(error(await f.connect())).toBe("verification_failed");
    expect(f.account.sessions).toEqual([]);
    expect(await f.page()).toContain("No account is connected");
  });

  it("refuses a browser that did not start, and a second use", async () => {
    const callback = f.account.approve(await f.start()).href;
    const { cookie } = f;
    f.cookie = "";
    expect((await f.send(callback)).status).toBe(400);
    f.cookie = cookie;
    expect((await f.send(callback)).status).toBe(303);
    expect((await f.send(callback)).status).toBe(400);
  });

  it("refuses a request that is too old", async () => {
    const callback = f.account.approve(await f.start()).href;
    f.clock += 11 * 60 * 1000;
    expect((await f.send(callback)).status).toBe(400);
  });

  it("refuses the answer of another server", async () => {
    const callback = f.account.approve(await f.start());
    callback.searchParams.set("iss", "https://evil.example");
    expect(error(await f.send(callback.href))).toBe("verification_failed");
    expect(f.account.count("/oauth/token")).toBe(0);
  });

  it("says so when the owner does not approve", async () => {
    const callback = f.account.approve(await f.start());
    callback.searchParams.delete("code");
    callback.searchParams.set("error", "access_denied");
    const response = await f.send(callback.href);
    expect(error(response)).toBe("access_denied");
    const page = await f.send(response.headers.get("location")!);
    expect(await page.text()).toContain("You did not approve");
  });

  it("refuses access that cannot be renewed", async () => {
    f.account.tokenResponse = { refresh_token: undefined };
    expect(error(await f.connect())).toBe("verification_failed");
    expect(f.account.sessions).toEqual([]);
  });
});

describe("a run", () => {
  it("does nothing before the owner connects", async () => {
    expect((await f.sync(article("a"))).status).toBe("not_connected");
    expect(f.account.requests).toEqual([]);
  });

  it("writes the publication and the articles once", async () => {
    await f.connect();
    const a = article("a", { textContent: "Text." });
    expect(await f.sync(a, article("b"))).toMatchObject({
      status: "synced",
      written: 3,
      remaining: 0,
    });
    expect([...f.account.records.keys()][0]).toBe(PUBLICATION);
    expect(f.account.records.get(idOf(a))).toMatchObject({
      site: `at://${OWNER}/${PUBLICATION}`,
      path: "/posts/a",
      textContent: "Text.",
    });
    const before = f.account.requests.length;
    expect(await f.sync(a, article("b"))).toMatchObject({ written: 0 });
    expect(f.account.requests).toHaveLength(before);
  });

  it("follows edits and deletions", async () => {
    await f.connect();
    const a = article("a");
    const b = article("b");
    await f.sync(a, b);
    const edited = article("a", { title: "New title" });
    expect(await f.sync(edited)).toMatchObject({ written: 1, deleted: 1 });
    expect(f.documents()).toEqual([idOf(a)]);
    expect(f.account.records.get(idOf(a))?.title).toBe("New title");
    // The last article too.
    await f.sync();
    expect(f.documents()).toEqual([]);
  });

  it.each<[string, Partial<StandardDocument>]>([
    ["path", { path: "/posts/renamed" }],
    ["publication date", { publishedAt: "2026-12-25T10:00:00Z" }],
  ])("leaves no old record when the %s changes", async (_name, change) => {
    await f.connect();
    await f.sync(article("a"));
    const moved = article("a", change);
    expect(idOf(moved)).not.toBe(idOf(article("a")));
    expect(await f.sync(moved)).toMatchObject({ deleted: 1, written: 1 });
    expect(f.documents()).toEqual([idOf(moved)]);
  });

  it("leaves the records of other publications and tools alone", async () => {
    const other = `${DOCUMENTS}3kaaaaaaaaaa2`;
    f.account.records.set(other, { site: "https://other.example" });
    await f.connect();
    await f.sync(article("a"));
    await f.sync();
    expect(f.documents()).toEqual([other]);
  });

  it("leaves the same path and date of another site in the account alone", async () => {
    const other = idOf(article("a"), "2xewzdeb5bjyt");
    const record = {
      site: "at://other/site.standard.publication/2xewzdeb5bjyt",
    };
    f.account.records.set(other, record);
    await f.connect();
    await f.sync(article("a"));
    expect(f.documents().sort()).toEqual([other, idOf(article("a"))].sort());
    await f.sync();
    expect(f.documents()).toEqual([other]);
    expect(f.account.records.get(other)).toEqual(record);
  });

  it("does a limited number of changes, deletions first", async () => {
    f = new Fixture({ maxWritesPerRun: 2 });
    await f.connect();
    const all = ["a", "b", "c"].map((name) => article(name));
    expect(await f.sync(...all)).toMatchObject({ written: 2, remaining: 2 });
    expect(await f.sync(...all)).toMatchObject({ written: 2, remaining: 0 });
    expect(
      await f.sync(article("a", { title: "2" }), article("b", { title: "2" })),
    ).toMatchObject({ deleted: 1, written: 1, remaining: 1 });
  });

  it("goes on after the server was not available", async () => {
    await f.connect();
    f.account.overrides.set(PUT, () => new Response("", { status: 503 }));
    expect(await f.sync(article("a"))).toMatchObject({
      status: "failed",
      reason: "server_unavailable",
      remaining: 2,
    });
    expect(await f.page()).toContain("The next one tries again");
    f.account.overrides.clear();
    expect(await f.sync(article("a"))).toMatchObject({ written: 2 });
    expect(await f.page()).not.toContain("alert");
  });

  it("deletes a record whose write was not confirmed", async () => {
    await f.connect();
    await f.sync();
    const a = article("a");
    // The server stores the record, and the answer gets lost.
    f.account.overrides.set(PUT, (body) => {
      const { collection, rkey, record } = JSON.parse(body);
      f.account.records.set(`${collection}/${rkey}`, record);
      throw new TypeError("connection reset");
    });
    await f.sync(a);
    f.account.overrides.clear();
    expect(f.documents()).toEqual([idOf(a)]);
    await f.sync();
    expect(f.documents()).toEqual([]);
  });

  it("writes again after an update that was not confirmed", async () => {
    await f.connect();
    const a = article("a", { title: "1" });
    await f.sync(a);
    f.account.overrides.set(PUT, (body) => {
      const { collection, rkey, record } = JSON.parse(body);
      f.account.records.set(`${collection}/${rkey}`, record);
      throw new TypeError("connection reset");
    });
    await f.sync(article("a", { title: "2" }));
    f.account.overrides.clear();
    // The owner goes back to the first version before the next run.
    expect(await f.sync(a)).toMatchObject({ written: 1 });
    expect(f.account.records.get(idOf(a))?.title).toBe("1");
  });

  it("does not let refused articles hold back the others", async () => {
    f = new Fixture({ maxWritesPerRun: 2 });
    await f.connect();
    f.account.overrides.set(PUT, (body) =>
      body.includes("/posts/bad") ? refusal() : null,
    );
    const all = ["bad-1", "bad-2", "bad-3", "good"].map((n) => article(n));
    for (let i = 0; i < 3; i++) await f.sync(...all);
    expect(f.documents()).toEqual([idOf(article("good"))]);
    // They are tried again, for when the server changes its mind.
    f.account.overrides.clear();
    for (let i = 0; i < 2; i++) await f.sync(...all);
    expect(f.documents()).toHaveLength(4);
  });

  it("tries the changes that did not work in turn", async () => {
    f = new Fixture({ maxWritesPerRun: 1 });
    await f.connect();
    await f.sync();
    const bad = ["1", "2", "3"].map((n) => article(n));
    const run = async (...documents: StandardDocument[]): Promise<void> => {
      f.clock++;
      await f.sync(...documents);
    };
    f.account.overrides.set(PUT, refusal);
    for (let i = 0; i < 3; i++) await run(...bad);
    // The server accepts the last one now. It does not wait behind the others.
    f.account.overrides.set(PUT, (body) =>
      body.includes("/posts/3") ? null : refusal(),
    );
    for (let i = 0; i < 3; i++) await run(...bad);
    expect(f.documents()).toEqual([idOf(article("3"))]);
    // Other content is a new change, not one that did not work.
    f.account.overrides.clear();
    const fixed = article("2", { title: "Corrected" });
    await run(article("1"), fixed, article("3"));
    expect(f.account.records.get(idOf(fixed))?.title).toBe("Corrected");
  });

  it("does the others when the server fails for one record", async () => {
    await f.connect();
    await f.sync(article("a"), article("b"));
    const rkey = idOf(article("a")).slice(DOCUMENTS.length);
    f.account.overrides.set(DELETE, (body) =>
      body.includes(rkey) ? new Response("", { status: 500 }) : null,
    );
    expect(await f.sync(article("c"))).toMatchObject({
      deleted: 1,
      written: 1,
      remaining: 1,
      reason: "server_unavailable",
    });
    expect(await f.page()).toContain("The next one tries again");
    f.account.overrides.clear();
    await f.sync(article("c"));
    expect(f.documents()).toEqual([idOf(article("c"))]);
  });

  it("writes again after a deletion that was not confirmed", async () => {
    await f.connect();
    const a = article("a");
    await f.sync(a);
    f.account.overrides.set(DELETE, (body) => {
      const { collection, rkey } = JSON.parse(body);
      f.account.records.delete(`${collection}/${rkey}`);
      throw new TypeError("connection reset");
    });
    await f.sync();
    f.account.overrides.clear();
    expect(await f.sync(a)).toMatchObject({ written: 1 });
    expect(f.documents()).toEqual([idOf(a)]);
  });

  it("says so when the server refuses the publication", async () => {
    await f.connect();
    f.account.overrides.set(PUT, refusal);
    expect(await f.sync(article("a"))).toMatchObject({
      status: "failed",
      reason: "publication_refused",
      written: 0,
    });
    expect(await f.page()).toContain("refused the publication");
  });

  it("goes on when the server refuses a deletion", async () => {
    await f.connect();
    await f.sync(article("a"));
    f.account.overrides.set(DELETE, refusal);
    expect(await f.sync(article("b"))).toMatchObject({
      status: "synced",
      written: 1,
      deleted: 0,
      refused: 1,
      remaining: 1,
    });
    // The connection stays for as long as a record is there.
    await f.act("remove");
    expect(await f.sync()).toMatchObject({ remaining: 3 });
    expect(await f.page()).toContain("3 records left");
    f.account.overrides.clear();
    expect(await f.sync()).toMatchObject({ deleted: 3, remaining: 0 });
    expect(f.account.records.size).toBe(0);
    expect(await f.page()).toContain("No account is connected");
  });

  it("keeps the record of an article that an edit made invalid", async () => {
    await f.connect();
    const a = article("a");
    await f.sync(a);
    const broken = article("a", { updatedAt: "yesterday" });
    const before = f.account.requests.length;
    for (let i = 0; i < 2; i++) {
      expect(await f.sync(broken)).toMatchObject({
        status: "synced",
        deleted: 0,
        refused: 1,
        reason: "article_invalid",
      });
    }
    expect(f.account.requests).toHaveLength(before);
    expect(f.documents()).toEqual([idOf(a)]);
    expect(await f.page()).toContain("a date that is not valid");
    await f.sync(a);
    expect(await f.page()).not.toContain("alert");
  });

  it("deletes the records when the owner asks as the run starts", async () => {
    await f.connect();
    await f.sync(article("a"));
    const during = interrupt("SELECT collection, rkey, hash", () =>
      f.act("remove"),
    );
    expect(
      await syncStandardSite(f.config, during, [article("a"), article("b")]),
    ).toMatchObject({ written: 0, deleted: 2, remaining: 0 });
    expect(f.account.records.size).toBe(0);
    expect(f.account.sessions).toEqual([]);
  });

  it("starts no change when its lease is about to end", async () => {
    await f.connect();
    f.account.overrides.set(PUT, () => {
      f.clock += 270_000;
      return null;
    });
    expect(await f.sync(article("a"))).toMatchObject({
      written: 1,
      remaining: 1,
    });
    expect(await f.sync(article("a"))).toMatchObject({ remaining: 0 });
  });

  it("does the other articles when the server refuses one", async () => {
    await f.connect();
    f.account.overrides.set(PUT, (body) =>
      body.includes("/posts/bad")
        ? Response.json({ error: "InvalidRequest" }, { status: 400 })
        : null,
    );
    expect(await f.sync(article("bad"), article("good"))).toMatchObject({
      status: "synced",
      written: 2,
      refused: 1,
      reason: "record_refused",
    });
    expect(f.documents()).toEqual([idOf(article("good"))]);
    expect(await f.page()).toContain("refused a change");
  });

  it("does the other articles when one is not valid", async () => {
    await f.connect();
    const result = await f.sync(
      article("no-title", { title: "" }),
      article("no-date", { publishedAt: "x" }),
      article("good"),
      article("good"),
    );
    expect(result).toMatchObject({ written: 2, refused: 3 });
    expect(f.documents()).toEqual([idOf(article("good"))]);
  });

  it("does not run two times at the same time", async () => {
    await f.connect();
    const results = await Promise.all([
      f.sync(article("a")),
      f.sync(article("a")),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["busy", "synced"]);
  });

  it("goes on when a run was killed", async () => {
    await f.connect();
    await env.AUTH_DB.prepare(
      "UPDATE standard_site_connections SET lease_until = ?",
    )
      .bind(f.clock + 1000)
      .run();
    expect((await f.sync(article("a"))).status).toBe("busy");
    f.clock += 1001;
    expect((await f.sync(article("a"))).status).toBe("synced");
  });

  it("uploads the icon with the publication, and only then", async () => {
    const icon = (key: string): StandardSiteConfig["icon"] => ({
      key,
      mimeType: "image/png",
      load: async () => new Uint8Array(10),
    });
    f = new Fixture({ icon: icon("1") });
    await f.connect();
    await f.sync(article("a"));
    await f.sync(article("a"), article("b"));
    expect(f.account.blobs).toHaveLength(1);
    expect(f.account.records.get(PUBLICATION)).toMatchObject({
      icon: { ref: { $link: "cid-1" } },
    });
    await syncStandardSite({ ...f.config, icon: icon("2")! }, env, [
      article("a"),
      article("b"),
    ]);
    expect(f.account.blobs).toHaveLength(2);
  });

  it("asks for a new connection when an icon needs one more permission", async () => {
    await f.connect();
    const icon = {
      key: "1",
      mimeType: "image/png",
      load: async () => new Uint8Array(10),
    };
    expect(
      await syncStandardSite({ ...f.config, icon }, env, []),
    ).toMatchObject({ status: "failed", reason: "access_insufficient" });
    expect(await f.page()).toContain("Connect it again");
  });
});

describe("the access", () => {
  it("is renewed when it expires, for as long as the owner wants", async () => {
    await f.connect();
    for (let i = 0; i < 3; i++) {
      f.clock += 24 * 60 * 60 * 1000;
      f.account.rotateNonce();
      const result = await f.sync(article("a", { title: `Version ${i}` }));
      expect(result).toMatchObject({ status: "synced" });
    }
    expect(f.account.sessions).toHaveLength(1);
  });

  it("is renewed once when the server ends a token early", async () => {
    await f.connect();
    f.account.sessions[0]!.access.expiresAt = 0;
    expect(await f.sync(article("a"))).toMatchObject({ written: 2 });
    expect(f.account.count("/oauth/token")).toBe(2);
  });

  it("is lost when the owner removes it at the server", async () => {
    await f.connect();
    await f.sync(article("a"));
    f.account.sessions = [];
    expect(await f.sync()).toMatchObject({
      status: "failed",
      reason: "access_lost",
    });
    expect(await f.page()).toContain("The connection ended");
    const before = f.account.requests.length;
    expect((await f.sync()).status).toBe("not_connected");
    expect(f.account.requests).toHaveLength(before);
    // The new connection still knows which record to delete.
    await f.connect();
    expect(await f.sync()).toMatchObject({ deleted: 1 });
    expect(f.documents()).toEqual([]);
  });

  it("is kept when the server only has a problem", async () => {
    await f.connect();
    f.clock += 3_600_000;
    const token = `${ISSUER}/oauth/token`;
    f.account.overrides.set(token, () => new Response("", { status: 500 }));
    expect(await f.sync()).toMatchObject({ reason: "server_unavailable" });
    f.account.overrides.clear();
    expect(await f.sync()).toMatchObject({ status: "synced" });
  });

  it("cannot be used after the secret changes", async () => {
    await f.connect();
    const changed = { ...env, TOKEN_SIGNING_KEY: "another" };
    expect(await syncStandardSite(f.config, changed, [])).toMatchObject({
      status: "failed",
      reason: "secret_changed",
    });
    expect((await f.sync()).status).toBe("not_connected");
  });

  it("ends when the owner disconnects, and the records stay", async () => {
    await f.connect();
    await f.sync(article("a"));
    await f.act("disconnect");
    expect(f.account.sessions).toEqual([]);
    expect((await f.sync()).status).toBe("not_connected");
    expect(f.documents()).toHaveLength(1);
  });

  it("replaces the old access when the owner connects again", async () => {
    await f.connect();
    await f.connect();
    expect(f.account.sessions).toHaveLength(1);
    expect(await f.sync()).toMatchObject({ status: "synced" });
  });

  it("writes all records again after a new connection", async () => {
    await f.connect();
    const a = article("a");
    await f.sync(a);
    await f.act("disconnect");
    f.account.records.clear();
    await f.connect();
    expect(await f.sync(a)).toMatchObject({ written: 2 });
    expect(f.account.records.size).toBe(2);
  });

  it("ends when the owner disconnects during a refresh", async () => {
    await f.connect();
    f.clock += 3_600_000;
    const during = interrupt("SET sealed = ?", () => f.act("disconnect"));
    expect(
      await syncStandardSite(f.config, during, [article("a")]),
    ).toMatchObject({ status: "failed", reason: "connection_replaced" });
    expect(f.account.sessions).toEqual([]);
  });

  it("stays when the owner connects again at the end of a removal", async () => {
    await f.connect();
    await f.sync(article("a"));
    await f.act("remove");
    const during = interrupt("AND state = 'removing'", async () => {
      await f.act("disconnect");
      await f.connect();
    });
    await syncStandardSite(f.config, during, []);
    expect(await f.page()).toContain("Connected since");
    expect(f.account.sessions).toHaveLength(1);
  });

  it("ends when a renewal gives other access", async () => {
    await f.connect();
    f.clock += 3_600_000;
    f.account.tokenResponse = { scope: "transition:generic" };
    expect(await f.sync()).toMatchObject({ reason: "access_lost" });
    expect(f.account.sessions).toEqual([]);
  });

  it("is reported to the owner when the server did not end it", async () => {
    await f.connect();
    f.account.overrides.set(
      `${ISSUER}/oauth/revoke`,
      () => new Response("", { status: 503 }),
    );
    const again = await f.connect();
    const connected = await f.send(again.headers.get("location")!);
    expect(await connected.text()).toContain(
      "did not confirm that the earlier",
    );
    const response = await f.act("disconnect");
    const page = await f.send(response.headers.get("location")!);
    expect(await page.text()).toContain("did not confirm it");
  });

  it("ends after all records are deleted, when the owner asks for that", async () => {
    f = new Fixture({ maxWritesPerRun: 2 });
    await f.connect();
    const all = [article("a"), article("b")];
    await f.sync(...all);
    await f.sync(...all);
    await f.act("remove");
    expect(await f.sync(...all)).toMatchObject({ deleted: 2, remaining: 1 });
    expect(await f.page()).toContain("1 record left");
    expect(await f.sync(...all)).toMatchObject({ deleted: 1, remaining: 0 });
    expect(f.account.records.size).toBe(0);
    expect(f.account.sessions).toEqual([]);
    expect(await f.page()).toContain("No account is connected");
  });
});

describe("configuration", () => {
  it.each<[string, Partial<StandardSiteConfig>]>([
    ["ownerUrl", { ownerUrl: "https://other.example/" }],
    ["ownerUrl", { ownerUrl: "https://site.example.evil/" }],
    ["basePath", { basePath: "/a/" }],
    ["maxWritesPerRun", { maxWritesPerRun: 0 }],
  ])("refuses a wrong %s", (name, change) => {
    expect(() => new Fixture(change)).toThrow(name);
  });

  it("fails loudly without a binding", async () => {
    const without = (name: string): StandardSiteEnv =>
      ({ ...env, [name]: undefined }) as unknown as StandardSiteEnv;
    for (const name of ["AUTH_DB", "TOKEN_SIGNING_KEY"]) {
      await expect(
        syncStandardSite(f.config, without(name), []),
      ).rejects.toThrow(name);
      await expect(
        f.handler(new Request(`${SITE}${PAGE}`), without(name)),
      ).rejects.toThrow(name);
    }
  });

  it("logs no address, title, account or token", async () => {
    await f.connect();
    await f.sync(article("secret-title"));
    f.account.sessions = [];
    f.clock += 3_600_000;
    await f.sync();
    const log = JSON.stringify(f.events);
    expect(log).toContain(StandardSiteLogEvent.Synced);
    expect(log).toContain(StandardSiteLogEvent.ConnectionLost);
    expect(log).not.toMatch(/secret-title|did:|refresh-|access-|\/posts\//);
  });
});
