import { beforeEach, describe, expect, it } from "vitest";

import type { BackendPageQuery, MastodonBackend } from "./backend.js";
import type { BackendList, BackendLists } from "./backend-lists.js";
import { encodeRemoteAccountId } from "./entities.js";
import { encodeSnowflake } from "./snowflake.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const ALICE = "https://remote.example/users/alice";
const BOB = "https://remote.example/users/bob";
const [aliceId, bobId] = [ALICE, BOB].map(encodeRemoteAccountId) as [
  string,
  string,
];
const friends: BackendList = {
  id: "7",
  title: "Friends",
  repliesPolicy: "list",
  exclusive: false,
};
const post = {
  id: encodeSnowflake(1_753_000_000_000, 1),
  receivedAt: 1_753_000_000_000,
  objectType: "Note",
  relayedBy: null,
  activity: {
    type: "Create",
    actor: ALICE,
    object: { type: "Note", content: "<p>hi</p>" },
  },
};

/** A backend with one list, that keeps what it was asked. */
function makeBackend(overrides: Partial<BackendLists> = {}) {
  const calls: unknown[][] = [];
  const log =
    <A extends unknown[], T>(name: string, answer: (...args: A) => T) =>
    async (...args: A): Promise<T> => {
      calls.push([name, ...args]);
      return answer(...args);
    };
  const lists: BackendLists = {
    all: log("all", () => [friends]),
    get: async (id) => (id === friends.id ? friends : null),
    create: log("create", (settings) => ({ id: "8", ...settings })),
    update: log("update", (_id, change) => ({ ...friends, ...change })),
    delete: log("delete", () => undefined),
    members: log("members", (_id: string, _query: BackendPageQuery) => ({
      entries: [{ profile: { actor: ALICE } }],
      firstCursor: "9",
      lastCursor: "4",
    })),
    add: log("add", () => null),
    remove: log("remove", () => undefined),
    timeline: log("timeline", () => ({ entries: [post] })),
    ...overrides,
  };
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    lists,
  };
  return { backend, calls };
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
  bearer = token,
) {
  const isForm = body instanceof URLSearchParams;
  const res = await api({ ...testConfig, ...config })(
    new Request(`https://owner.example/api/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body && !isForm ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: isForm ? body : JSON.stringify(body) } : {}),
    }),
  );
  return {
    status: res.status,
    link: res.headers.get("link"),
    body: (await res.json()) as unknown,
  };
}

const friendsEntity = {
  id: "7",
  title: "Friends",
  replies_policy: "list",
  exclusive: false,
};
const notFound = { status: 404, body: { error: "Record not found" } };

describe("reading lists", () => {
  it("gives all lists, one list, and the lists of an account", async () => {
    const { backend, calls } = makeBackend();
    for (const path of ["lists", `accounts/${aliceId}/lists`]) {
      expect(await send({ backend }, "GET", path)).toMatchObject({
        status: 200,
        body: [friendsEntity],
      });
    }
    expect(calls).toEqual([["all"], ["all", ALICE]]);
    expect(await send({ backend }, "GET", "lists/7")).toMatchObject({
      status: 200,
      body: friendsEntity,
    });
    expect(await send({ backend }, "GET", "lists/6")).toMatchObject(notFound);
  });

  it("has the owner in no list, and does not know a wrong account id", async () => {
    const { backend } = makeBackend();
    expect(await send({ backend }, "GET", "accounts/1/lists")).toMatchObject({
      status: 200,
      body: [],
    });
    expect(await send({ backend }, "GET", "accounts/x/lists")).toMatchObject(
      notFound,
    );
  });

  it("gives the accounts with links, and all of them for limit=0", async () => {
    const { backend, calls } = makeBackend();
    const page = await send({ backend }, "GET", "lists/7/accounts?max_id=12");
    expect(page.body).toMatchObject([
      { id: aliceId, acct: "alice@remote.example" },
    ]);
    expect(page.link).toContain("max_id=4");
    expect(page.link).toContain("min_id=9");
    // Ice Cubes and Tusky ask for all members.
    const all = await send({ backend }, "GET", "lists/7/accounts?limit=0");
    expect(all.link).toBeNull();
    expect(calls).toMatchObject([
      ["members", "7", { limit: 40, maxId: "12" }],
      ["members", "7", { limit: Infinity }],
    ]);
    expect(await send({ backend }, "GET", "lists/6/accounts")).toMatchObject(
      notFound,
    );
  });

  it("gives the timeline of a list that is there", async () => {
    const { backend, calls } = makeBackend();
    const page = await send(
      { backend },
      "GET",
      "timelines/list/7?limit=5&min_id=3",
    );
    expect(page.body).toMatchObject([{ id: post.id, content: "<p>hi</p>" }]);
    expect(page.link).toContain(`max_id=${post.id}`);
    expect(calls).toMatchObject([["timeline", "7", { limit: 5, minId: "3" }]]);
    expect(await send({ backend }, "GET", "timelines/list/6")).toMatchObject(
      notFound,
    );
  });

  it("has no lists with a backend that has none", async () => {
    const { lists: _lists, ...backend } = makeBackend().backend;
    expect(await send({ backend }, "GET", "lists")).toMatchObject({
      status: 200,
      body: [],
    });
    for (const path of ["lists/7", "lists/7/accounts", "timelines/list/7"]) {
      expect(await send({ backend }, "GET", path)).toMatchObject(notFound);
    }
  });

  it("refuses an app-level token", async () => {
    const { backend, calls } = makeBackend();
    const appToken = await obtainAccessToken("client_credentials");
    for (const path of [
      "lists",
      "lists/7",
      "lists/7/accounts",
      "timelines/list/7",
      `accounts/${aliceId}/lists`,
    ]) {
      const res = await send({ backend }, "GET", path, undefined, appToken);
      expect(res.status, path).toBe(422);
    }
    expect(calls).toEqual([]);
  });
});

describe("changing lists", () => {
  it.each<[string, string, Record<string, unknown> | URLSearchParams | null]>([
    // Ice Cubes sends no body.
    ["the query", "?title=Bikes&replies_policy=none&exclusive=true", null],
    [
      "a form",
      "",
      new URLSearchParams({
        title: " Bikes ",
        replies_policy: "none",
        exclusive: "true",
      }),
    ],
    ["JSON", "", { title: "Bikes", replies_policy: "none", exclusive: true }],
  ])("makes a list from %s", async (_name, query, body) => {
    const { backend, calls } = makeBackend();
    expect(
      await send(
        { backend, allowWrites: true },
        "POST",
        `lists${query}`,
        body ?? undefined,
      ),
    ).toMatchObject({
      status: 200,
      body: {
        id: "8",
        title: "Bikes",
        replies_policy: "none",
        exclusive: true,
      },
    });
    expect(calls).toEqual([
      ["create", { title: "Bikes", repliesPolicy: "none", exclusive: true }],
    ]);
  });

  it("has Mastodon's defaults, and refuses what is not valid", async () => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    await send(config, "POST", "lists", { title: "Bikes" });
    expect(calls).toEqual([
      ["create", { title: "Bikes", repliesPolicy: "list", exclusive: false }],
    ]);
    for (const [body, error] of [
      [{}, "Validation failed: Title can't be blank"],
      [{ title: "  " }, "Validation failed: Title can't be blank"],
      [
        { title: "x".repeat(257) },
        "Validation failed: Title is too long (maximum is 256 characters)",
      ],
      [
        { title: "a", replies_policy: "some" },
        "'some' is not a valid replies_policy",
      ],
    ] as const) {
      expect(await send(config, "POST", "lists", body)).toMatchObject({
        status: 422,
        body: { error },
      });
    }
    expect(calls).toHaveLength(1);
  });

  it("shows why the backend refuses a new list", async () => {
    const { backend } = makeBackend({
      create: async () => ({ refused: 422, message: "Too many" }),
    });
    expect(
      await send({ backend, allowWrites: true }, "POST", "lists?title=a"),
    ).toMatchObject({ status: 422, body: { error: "Too many" } });
  });

  it("changes only the settings that it gets, and deletes a list", async () => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    expect(
      await send(config, "PUT", "lists/7?exclusive=false&title=Family"),
    ).toMatchObject({ status: 200, body: { id: "7", title: "Family" } });
    await send(config, "PUT", "lists/7", { replies_policy: "followed" });
    expect(await send(config, "PUT", "lists/7?title=")).toMatchObject({
      status: 422,
    });
    expect(await send(config, "DELETE", "lists/7")).toMatchObject({
      status: 200,
      body: {},
    });
    expect(calls).toEqual([
      ["update", "7", { title: "Family", exclusive: false }],
      ["update", "7", { repliesPolicy: "followed" }],
      ["delete", "7"],
    ]);
  });

  it("adds and removes accounts from the query, a form or JSON", async () => {
    const { backend, calls } = makeBackend();
    const config = { backend, allowWrites: true };
    const query = `lists/7/accounts?account_ids[]=${aliceId}&account_ids[]=${bobId}`;
    const form = new URLSearchParams([
      ["account_ids[]", aliceId],
      ["account_ids[]", bobId],
    ]);
    const json = { account_ids: [aliceId, bobId, aliceId] };
    for (const method of ["POST", "DELETE"]) {
      for (const [path, body] of [
        [query, undefined],
        ["lists/7/accounts", form],
        ["lists/7/accounts", json],
      ] as const) {
        expect(await send(config, method, path, body)).toMatchObject({
          status: 200,
          body: {},
        });
      }
    }
    const both = ["7", [ALICE, BOB]];
    expect(calls).toEqual([
      ...Array.from({ length: 3 }, () => ["add", ...both]),
      ...Array.from({ length: 3 }, () => ["remove", ...both]),
    ]);
  });

  it("adds no account when one id is wrong, and shows a refusal", async () => {
    const { backend, calls } = makeBackend({
      add: async () => ({ refused: 422, message: "Taken" }),
    });
    const config = { backend, allowWrites: true };
    for (const other of ["1", "x", "r_"]) {
      expect(
        await send(config, "POST", "lists/7/accounts", {
          account_ids: [aliceId, other],
        }),
        other,
      ).toMatchObject(notFound);
    }
    expect(
      await send(config, "POST", "lists/7/accounts", {
        account_ids: [aliceId],
      }),
    ).toMatchObject({ status: 422, body: { error: "Taken" } });
    // One that cannot be in the list is out of it.
    await send(config, "DELETE", "lists/7/accounts", {
      account_ids: ["1", aliceId],
    });
    expect(calls).toEqual([["remove", "7", [ALICE]]]);
  });

  const WRITES = [
    ["POST", "lists?title=a"],
    ["PUT", "lists/7?title=a"],
    ["DELETE", "lists/7"],
    ["POST", `lists/7/accounts?account_ids[]=${aliceId}`],
    ["DELETE", `lists/7/accounts?account_ids[]=${aliceId}`],
  ] as const;

  it.each(WRITES)("%s %s needs the opt-in and the scope", async (...call) => {
    const { backend, calls } = makeBackend();
    expect(await send({ backend }, ...call)).toMatchObject(notFound);
    const config = { backend, allowWrites: true };
    const refused = await obtainAccessToken(
      "authorization_code",
      "read write:follows follow",
    );
    expect(await send(config, ...call, undefined, refused)).toMatchObject({
      status: 403,
    });
    const app = await obtainAccessToken("client_credentials");
    expect(await send(config, ...call, undefined, app)).toMatchObject({
      status: 422,
    });
    expect(calls).toEqual([]);
    const granted = await obtainAccessToken(
      "authorization_code",
      "write:lists",
    );
    expect(await send(config, ...call, undefined, granted)).toMatchObject({
      status: 200,
    });
  });

  it.each(WRITES.slice(1))(
    "%s %s is a 404 for a list that is not there",
    async (method, path) => {
      const { backend, calls } = makeBackend();
      expect(
        await send(
          { backend, allowWrites: true },
          method,
          path.replace("/7", "/6"),
        ),
      ).toMatchObject(notFound);
      expect(calls).toEqual([]);
    },
  );
});
