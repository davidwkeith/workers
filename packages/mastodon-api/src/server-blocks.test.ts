import { beforeEach, describe, expect, it } from "vitest";

import type { MastodonBackend } from "./backend.js";
import { encodeRemoteAccountId } from "./entities.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const ALICE = "https://spam.example/users/alice";

function recordingBackend() {
  const calls: unknown[][] = [];
  const state = {
    actor: ALICE,
    following: false,
    requested: false,
    followedBy: false,
    requestedBy: false,
    blocking: false,
    blockingServer: true,
  };
  const backend: MastodonBackend = {
    account: async () => ({
      counts: { followers: 0, following: 0, statuses: 0 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    relationships: async () => [state],
    setFollowing: async () => state,
    serverBlocks: {
      list: async (query) => {
        calls.push(["list", query]);
        return {
          entries: ["spam.example", "ads.example"],
          firstCursor: "9",
          lastCursor: "7",
        };
      },
      block: async (host) => {
        calls.push(["block", host]);
        return host === "owner.example"
          ? { refused: 422, message: "Validation failed: own server" }
          : null;
      },
      unblock: async (host) => {
        calls.push(["unblock", host]);
      },
    },
  };
  return { calls, backend };
}

const URL_OF_LIST = "https://owner.example/api/v1/domain_blocks";

function send(
  handler: ReturnType<typeof api>,
  method: string,
  token: string,
  body?: BodyInit | null,
  query = "",
) {
  return handler(
    new Request(`${URL_OF_LIST}${query}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(typeof body === "string"
          ? { "content-type": "application/json" }
          : {}),
      },
      ...(body ? { body } : {}),
    }),
  );
}

beforeEach(resetDb);

describe.each([
  ["POST", "block"],
  ["DELETE", "unblock"],
])("%s /api/v1/domain_blocks", (method, call) => {
  it("takes the server from a form, JSON or the query", async () => {
    const { calls, backend } = recordingBackend();
    const on = api({ ...testConfig, allowWrites: true, backend });
    const form = new URLSearchParams({ domain: "spam.example" });
    const json = JSON.stringify({ domain: "spam.example" });
    for (const scopes of ["write:blocks", "read follow", "write"]) {
      const token = await obtainAccessToken("authorization_code", scopes);
      for (const answer of [
        await send(on, method, token, form),
        await send(on, method, token, json),
        await send(on, method, token, null, `?${form}`),
      ]) {
        expect(answer.status).toBe(200);
        expect(await answer.json()).toEqual({});
      }
    }
    expect(calls).toEqual(Array(9).fill([call, "spam.example"]));
  });

  it.each([
    [" Spam.Example/ ", "spam.example"],
    ["spam.example.", "spam.example"],
    ["bücher.example", "xn--bcher-kva.example"],
  ])("reads %j as %s", async (domain, host) => {
    const { calls, backend } = recordingBackend();
    const on = api({ ...testConfig, allowWrites: true, backend });
    const token = await obtainAccessToken("authorization_code", "write");
    await send(on, method, token, JSON.stringify({ domain }));
    expect(calls).toEqual([[call, host]]);
  });

  it.each([
    [undefined, "can't be blank"],
    [" ", "can't be blank"],
    [["spam.example"], "can't be blank"],
    ["spam example", "is not a valid domain name"],
    ["https://spam.example", "is not a valid domain name"],
    ["spam.example/users", "is not a valid domain name"],
    ["alice@spam.example", "is not a valid domain name"],
    ["spam.example:8443", "is not a valid domain name"],
    ["spam..example", "is not a valid domain name"],
    ["*.example", "is not a valid domain name"],
    [`${"a".repeat(64)}.example`, "is not a valid domain name"],
    [`${"a.".repeat(130)}example`, "is not a valid domain name"],
  ])("refuses %j", async (domain, message) => {
    const { calls, backend } = recordingBackend();
    const on = api({ ...testConfig, allowWrites: true, backend });
    const token = await obtainAccessToken("authorization_code", "write");
    const res = await send(on, method, token, JSON.stringify({ domain }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: `Validation failed: Domain ${message}`,
    });
    expect(calls).toEqual([]);
  });

  it("is refused without writes on, a token, an account or the scope", async () => {
    const { calls, backend } = recordingBackend();
    const on = api({ ...testConfig, allowWrites: true, backend });
    const body = JSON.stringify({ domain: "spam.example" });
    const status = async (handler: typeof on, token: string) =>
      (await send(handler, method, token, body)).status;
    const write = await obtainAccessToken("authorization_code", "read write");
    expect(await status(api({ ...testConfig, backend }), write)).toBe(404);
    expect(await status(api({ ...testConfig, allowWrites: true }), write)).toBe(
      404,
    );
    expect(await status(on, "wrong")).toBe(401);
    const app = await obtainAccessToken("client_credentials", "read write");
    expect(await status(on, app)).toBe(422);
    const other = await obtainAccessToken(
      "authorization_code",
      "read write:mutes",
    );
    expect(await status(on, other)).toBe(403);
    expect(calls).toEqual([]);
  });
});

it("passes on why the backend refuses a server", async () => {
  const { backend } = recordingBackend();
  const on = api({ ...testConfig, allowWrites: true, backend });
  const token = await obtainAccessToken("authorization_code", "write");
  const body = JSON.stringify({ domain: "owner.example" });
  const res = await send(on, "POST", token, body);
  expect(res.status).toBe(422);
  expect(await res.json()).toEqual({ error: "Validation failed: own server" });
});

describe("GET /api/v1/domain_blocks", () => {
  it("gives the names, and pages by the cursors of the list", async () => {
    const { calls, backend } = recordingBackend();
    const token = await obtainAccessToken("authorization_code", "read");
    const handler = api({ ...testConfig, backend });
    const res = await send(handler, "GET", token, null, "?max_id=12");
    expect(await res.json()).toEqual(["spam.example", "ads.example"]);
    expect(res.headers.get("link")).toMatch(/[?&]max_id=7[^>]*>; rel="next"/);
    await send(handler, "GET", token, null, "?limit=999");
    expect(calls).toMatchObject([
      ["list", { limit: 100, maxId: "12" }],
      ["list", { limit: 200 }],
    ]);
  });

  it("is for the owner only, and empty without a backend that has it", async () => {
    const { calls, backend } = recordingBackend();
    const handler = api({ ...testConfig, backend });
    const app = await obtainAccessToken("client_credentials", "read");
    expect((await send(handler, "GET", app)).status).toBe(422);
    const token = await obtainAccessToken("authorization_code", "read");
    expect(await (await send(api(), "GET", token)).json()).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("an account on a blocked server", () => {
  const id = encodeRemoteAccountId(ALICE);

  it("has domain_blocking in its Relationship", async () => {
    const { backend } = recordingBackend();
    const token = await obtainAccessToken("authorization_code", "read");
    const res = await api({ ...testConfig, backend })(
      new Request(
        `https://owner.example/api/v1/accounts/relationships?id[]=${id}`,
        { headers: { authorization: `Bearer ${token}` } },
      ),
    );
    expect(await res.json()).toMatchObject([
      { id, domain_blocking: true, blocking: false },
    ]);
  });

  it("cannot be followed", async () => {
    const { backend } = recordingBackend();
    const token = await obtainAccessToken("authorization_code", "write");
    const res = await api({ ...testConfig, allowWrites: true, backend })(
      new Request(`https://owner.example/api/v1/accounts/${id}/follow`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "This action is not allowed" });
  });
});
