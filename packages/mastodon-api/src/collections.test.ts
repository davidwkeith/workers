import { beforeEach, describe, expect, it } from "vitest";

import type {
  BackendCollection,
  BackendCollections,
} from "./backend-collections.js";
import type { MastodonBackend } from "./backend.js";
import { encodeRemoteAccountId } from "./entities.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const ALICE = "https://remote.example/users/alice";
const BOB = "https://remote.example/users/bob";
const [aliceId, bobId] = [ALICE, BOB].map(encodeRemoteAccountId) as [
  string,
  string,
];
const AT = Date.UTC(2026, 11, 24, 12);
const ME = "https://owner.example/users/owner";

const mine: BackendCollection = {
  id: "7",
  uri: `${ME}/featured_collections/7`,
  curator: null,
  name: "Bakers",
  description: "Bread & <cake>",
  language: "en",
  tag: "Bread",
  sensitive: false,
  discoverable: true,
  items: [
    { profile: { actor: BOB, name: "Bob" }, state: "accepted", createdAt: AT },
    { profile: null, state: "accepted", createdAt: AT },
    { profile: { actor: ALICE }, state: "pending", createdAt: AT },
  ],
  createdAt: AT,
  updatedAt: AT + 1000,
};
const hers: BackendCollection = {
  ...mine,
  id: "c_abc",
  uri: "https://remote.example/collections/1",
  url: "https://remote.example/@alice/collections/1",
  curator: { actor: ALICE, name: "Alice" },
  description: '<p>Hi<script>x()</script></p><img src="x">',
  tag: null,
  items: [],
  itemCount: 4,
};

/** A backend with two collections, that keeps what it was asked. */
function makeBackend(overrides: Partial<BackendCollections> = {}) {
  const calls: unknown[][] = [];
  const log =
    <A extends unknown[], T>(name: string, answer: (...args: A) => T) =>
    async (...args: A): Promise<T> => {
      calls.push([name, ...args]);
      return answer(...args);
    };
  const collections: BackendCollections = {
    own: log("own", () => ({ collections: [mine], hasMore: true })),
    of: log("of", () => ({ collections: [hers], hasMore: false })),
    withOwner: log("withOwner", () => ({ collections: [], hasMore: false })),
    get: log(
      "get",
      (id) => [mine, hers].find((known) => known.id === id) ?? null,
    ),
    create: log("create", (settings) => ({ ...mine, ...settings, items: [] })),
    update: log("update", (id, change) =>
      id === "7" ? { ...mine, ...change } : null,
    ),
    delete: log("delete", (id) => id === "7"),
    add: log("add", (id, actor) =>
      id === "7"
        ? {
            profile: actor ? { actor } : null,
            state: "pending" as const,
            createdAt: AT,
          }
        : null,
    ),
    remove: log("remove", () => true),
    leave: log("leave", () => true),
    ...overrides,
  };
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
      settings: {
        featureApproval: {
          automatic: ["public"],
          manual: [],
          currentUser: "automatic",
        },
      },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    collections,
  };
  return { backend, calls };
}

/** What the tests read of the answers. */
interface Answer {
  readonly accounts: readonly {
    readonly id: string;
    readonly feature_approval: { readonly current_user: string };
  }[];
  readonly collection: Record<string, unknown>;
  readonly collection_item: Record<string, unknown>;
  readonly collections: readonly unknown[];
  readonly error: { readonly error: string; readonly details: object };
}

let token: string;

beforeEach(async () => {
  await resetDb();
  token = await obtainAccessToken();
});

async function send(
  config: Partial<typeof testConfig>,
  method: string,
  path: string,
  body?: Record<string, unknown> | URLSearchParams,
  bearer: string | null = token,
) {
  const isForm = body instanceof URLSearchParams;
  const res = await api({ ...testConfig, ...config })(
    new Request(`https://owner.example/api/v1/${path}`, {
      method,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(body && !isForm ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: isForm ? body : JSON.stringify(body) } : {}),
    }),
  );
  return {
    status: res.status,
    link: res.headers.get("link"),
    body: await res.json<Answer>(),
  };
}

const notFound = { status: 404, body: { error: "Record not found" } };
const notAllowed = {
  status: 403,
  body: { error: "This action is not allowed" },
};

describe("reading collections", () => {
  it("gives a collection with its accounts, each once and the curator first", async () => {
    const { backend } = makeBackend();
    const { status, body } = await send({ backend }, "GET", "collections/7");
    expect(status).toBe(200);
    expect(body.accounts.map(({ id }) => id)).toEqual(["1", bobId, aliceId]);
    expect(body.accounts[0]!.feature_approval).toEqual({
      automatic: ["public"],
      manual: [],
      current_user: "automatic",
    });
    expect(body.accounts[1]!.feature_approval.current_user).toBe("missing");
    expect(body.collection).toEqual({
      id: "7",
      account_id: "1",
      uri: mine.uri,
      url: mine.uri,
      name: "Bakers",
      description: "Bread & <cake>",
      language: "en",
      local: true,
      sensitive: false,
      discoverable: true,
      tag: { name: "Bread", url: "https://owner.example/tags/Bread" },
      item_count: 3,
      items: [
        [bobId, "accepted"],
        ["1", "accepted"],
        [aliceId, "pending"],
      ].map(([id, state]) => ({
        id,
        account_id: id,
        state,
        created_at: "2026-12-24T12:00:00.000Z",
      })),
      created_at: "2026-12-24T12:00:00.000Z",
      updated_at: "2026-12-24T12:00:01.000Z",
    });
  });

  it("makes the text of another server safe, and gives its number of items", async () => {
    const { backend } = makeBackend();
    const { body } = await send({ backend }, "GET", "collections/c_abc");
    expect(body.collection).toMatchObject({
      account_id: aliceId,
      url: hers.url,
      description: "<p>Hi</p>",
      local: false,
      tag: null,
      item_count: 4,
      items: [],
    });
    expect(body.accounts).toMatchObject([
      { id: aliceId, display_name: "Alice" },
    ]);
    expect(await send({ backend }, "GET", "collections/8")).toMatchObject(
      notFound,
    );
  });

  it("gives no account for a rejected or revoked item", async () => {
    const { backend } = makeBackend({
      add: async () => ({
        profile: { actor: BOB },
        state: "revoked",
        createdAt: AT,
      }),
    });
    const { body } = await send(
      { backend, allowWrites: true },
      "POST",
      "collections/7/items",
      { account_id: bobId },
    );
    expect(body.collection_item).toEqual({
      id: bobId,
      state: "revoked",
      created_at: "2026-12-24T12:00:00.000Z",
    });
  });

  it("gives the collections of an account in pages with an offset", async () => {
    const { backend, calls } = makeBackend();
    const own = await send(
      { backend },
      "GET",
      "accounts/1/collections?limit=3&offset=2",
    );
    expect(own.body.collections).toMatchObject([{ id: "7" }]);
    expect(own.link).toBe(
      '<https://owner.example/api/v1/accounts/1/collections?limit=3&offset=5>; rel="next", ' +
        '<https://owner.example/api/v1/accounts/1/collections?limit=3&offset=0>; rel="prev"',
    );
    const other = await send(
      { backend },
      "GET",
      `accounts/${aliceId}/collections?limit=500&offset=-1`,
    );
    expect(other.body.collections).toMatchObject([{ id: "c_abc" }]);
    expect(other.link).toBeNull();
    expect(
      await send({ backend }, "GET", "accounts/x/collections"),
    ).toMatchObject(notFound);
    expect(calls).toEqual([
      ["own", { offset: 2, limit: 3 }, true],
      ["of", ALICE, { offset: 0, limit: 80 }],
    ]);
  });

  it("gives the collections that have the owner, and of nobody else", async () => {
    const { backend, calls } = makeBackend();
    expect(
      await send({ backend }, "GET", "accounts/1/in_collections"),
    ).toMatchObject({ status: 200, body: { collections: [] } });
    expect(
      await send({ backend }, "GET", `accounts/${aliceId}/in_collections`),
    ).toMatchObject(notAllowed);
    expect(
      await send({ backend }, "GET", "accounts/x/in_collections"),
    ).toMatchObject(notFound);
    expect(calls).toEqual([["withOwner", { offset: 0, limit: 40 }]]);
  });

  it("answers without a backend", async () => {
    for (const path of ["accounts/1/collections", "accounts/1/in_collections"])
      expect(await send({}, "GET", path)).toMatchObject({
        status: 200,
        body: { collections: [] },
      });
    expect(await send({}, "GET", "collections/7")).toMatchObject(notFound);
  });
});

describe("who reads collections", () => {
  it("gives a guest what the owner shows, and asks no other server", async () => {
    const { backend, calls } = makeBackend();
    await send({ backend }, "GET", "accounts/1/collections", undefined, null);
    await send({ backend }, "GET", "collections/7", undefined, null);
    expect(
      await send(
        { backend },
        "GET",
        `accounts/${aliceId}/collections`,
        undefined,
        null,
      ),
    ).toMatchObject({ status: 200, body: { collections: [] } });
    expect(calls).toEqual([
      ["own", { offset: 0, limit: 40 }, false],
      ["get", "7", false],
    ]);
  });

  it("takes an app without the owner's approval for a guest", async () => {
    const { backend, calls } = makeBackend();
    const appToken = await obtainAccessToken("client_credentials");
    await send({ backend }, "GET", "collections/7", undefined, appToken);
    expect(calls).toEqual([["get", "7", false]]);
  });

  it("refuses a bad token, and one without the scope", async () => {
    const { backend, calls } = makeBackend();
    const narrow = await obtainAccessToken(
      "authorization_code",
      "read:accounts",
    );
    for (const path of ["accounts/1/collections", "collections/7"]) {
      expect(
        await send({ backend }, "GET", path, undefined, "wrong"),
      ).toMatchObject({ status: 401 });
      expect(
        await send({ backend }, "GET", path, undefined, narrow),
      ).toMatchObject({
        status: 403,
        body: { error: "This action is outside the authorized scopes" },
      });
    }
    expect(calls).toEqual([]);
  });
});

describe("changing collections", () => {
  it("makes one with its accounts, from JSON or a form", async () => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    const made = await send(config, "POST", "collections", {
      name: "  Bakers  ",
      description: "Bread",
      language: "en",
      tag_name: "#Bread",
      sensitive: true,
      discoverable: false,
      account_ids: [aliceId, "1", aliceId],
    });
    expect(made).toMatchObject({
      status: 200,
      body: { collection: { name: "Bakers", account_id: "1" } },
    });
    await send(
      config,
      "POST",
      "collections",
      new URLSearchParams([
        ["name", "Bakers"],
        ["account_ids[]", bobId],
      ]),
    );
    expect(calls).toEqual([
      [
        "create",
        {
          name: "Bakers",
          description: "Bread",
          language: "en",
          tag: "Bread",
          sensitive: true,
          discoverable: false,
        },
        [ALICE, null],
      ],
      [
        "create",
        {
          name: "Bakers",
          description: "",
          language: null,
          tag: null,
          sensitive: false,
          discoverable: true,
        },
        [BOB],
      ],
    ]);
  });

  it("says what is wrong with the settings, as Mastodon does", async () => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    expect(await send(config, "POST", "collections", {})).toMatchObject({
      status: 422,
      body: {
        error: {
          error: "Validation failed: Name can't be blank",
          details: {
            name: [{ error: "ERR_BLANK", description: "can't be blank" }],
          },
        },
      },
    });
    const wrong = await send(config, "PATCH", "collections/7", {
      name: "x".repeat(41),
      description: "x".repeat(101),
      language: "English!",
      tag_name: "two words",
    });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.error).toBe(
      "Validation failed: Name is too long (maximum is 40 characters), Description is too long (maximum is 100 characters), Language is invalid, Tag name cannot be used",
    );
    expect(Object.keys(wrong.body.error.details)).toEqual([
      "name",
      "description",
      "language",
      "tag_name",
    ]);
    expect(calls).toEqual([]);
    // Characters, not UTF-16 units.
    const long = "🍞".repeat(40);
    expect(
      await send(config, "POST", "collections", { name: long }),
    ).toMatchObject({ status: 200 });
  });

  it("changes only the settings that are there", async () => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    await send(config, "PATCH", "collections/7", { sensitive: true });
    await send(config, "PUT", "collections/7", {
      tag_name: "",
      language: null,
    });
    expect(calls).toEqual([
      ["update", "7", { sensitive: true }],
      ["update", "7", { tag: null, language: null }],
    ]);
    expect(
      await send(config, "PATCH", "collections/8", { name: "New" }),
    ).toMatchObject(notFound);
  });

  it("deletes one, and knows when it is not there", async () => {
    const config = { ...makeBackend(), allowWrites: true };
    expect(await send(config, "DELETE", "collections/7")).toMatchObject({
      status: 200,
      body: {},
    });
    expect(await send(config, "DELETE", "collections/8")).toMatchObject(
      notFound,
    );
  });

  it("adds an account and takes one out", async () => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    expect(
      await send(config, "POST", "collections/7/items", {
        account_id: aliceId,
      }),
    ).toMatchObject({
      status: 200,
      body: {
        collection_item: {
          id: aliceId,
          account_id: aliceId,
          state: "pending",
        },
      },
    });
    expect(await send(config, "POST", "collections/7/items")).toMatchObject({
      status: 422,
      body: { error: "`account_id` parameter is missing" },
    });
    for (const [path, account_id] of [
      ["collections/7/items", "x"],
      ["collections/8/items", aliceId],
    ] as const)
      expect(await send(config, "POST", path, { account_id })).toMatchObject(
        notFound,
      );
    expect(
      await send(config, "DELETE", `collections/7/items/${aliceId}`),
    ).toMatchObject({ status: 200, body: {} });
    expect(await send(config, "DELETE", "collections/7/items/x")).toMatchObject(
      notFound,
    );
    expect(calls).toEqual([
      ["add", "7", ALICE],
      ["add", "8", ALICE],
      ["remove", "7", ALICE],
    ]);
  });

  it("passes on why an account cannot be added", async () => {
    const refusal = { refused: 403, message: "No." } as const;
    const { backend } = makeBackend({
      add: async () => refusal,
      create: async () => refusal,
    });
    const config = { backend, allowWrites: true };
    const answer = { status: 403, body: { error: "No." } };
    expect(
      await send(config, "POST", "collections/7/items", {
        account_id: aliceId,
      }),
    ).toMatchObject(answer);
    expect(
      await send(config, "POST", "collections", {
        name: "Bakers",
        account_ids: [aliceId],
      }),
    ).toMatchObject(answer);
  });

  it("lets the owner leave, and nobody else", async () => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    expect(
      await send(config, "POST", "collections/c_abc/items/1/revoke"),
    ).toMatchObject({ status: 200, body: {} });
    expect(
      await send(config, "POST", `collections/7/items/${aliceId}/revoke`),
    ).toMatchObject(notAllowed);
    expect(calls).toEqual([["leave", "c_abc"]]);
  });

  it("is not there without allowWrites, and needs write:collections", async () => {
    const { backend, calls } = makeBackend();
    const narrow = await obtainAccessToken(
      "authorization_code",
      "read write:lists",
    );
    for (const [method, path] of [
      ["POST", "collections"],
      ["PATCH", "collections/7"],
      ["PUT", "collections/7"],
      ["DELETE", "collections/7"],
      ["POST", "collections/7/items"],
      ["DELETE", `collections/7/items/${aliceId}`],
      ["POST", "collections/7/items/1/revoke"],
    ] as const) {
      const body = { name: "Bakers", account_id: aliceId };
      expect(await send({ backend }, method, path, body)).toMatchObject(
        notFound,
      );
      expect(
        await send({ backend, allowWrites: true }, method, path, body, narrow),
      ).toMatchObject({ status: 403 });
    }
    expect(calls).toEqual([]);
  });
});
