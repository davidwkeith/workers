import { beforeEach, describe, expect, it } from "vitest";

import type { BackendReportInput, MastodonBackend } from "./backend.js";
import type { InstanceRule } from "./config.js";
import { encodeRemoteAccountId } from "./entities.js";
import { api, obtainAccessToken, resetDb, testConfig } from "./test-harness.js";

const ALICE = "https://a.example/users/alice";
const ALICE_ID = encodeRemoteAccountId(ALICE);
const KEPT = {
  actor: ALICE,
  statusIds: [],
  comment: "",
  category: "other",
  forward: false,
};

function recordingBackend() {
  const reports: BackendReportInput[] = [];
  return {
    reports,
    account: async () => ({
      counts: { followers: 1, following: 2, statuses: 3 },
    }),
    timeline: async () => ({ entries: [] }),
    notifications: async () => ({ entries: [] }),
    entry: async () => null,
    actorProfile: async (actor) => ({ actor, name: "Alice" }),
    report: async (input) => {
      reports.push(input);
      return input.actor === ALICE
        ? { id: "7", createdAt: 1_800_000_000_000 }
        : null;
    },
  } satisfies MastodonBackend & { reports: unknown[] };
}

const post = (token: string, body?: BodyInit, query = "") =>
  new Request(`https://owner.example/api/v1/reports${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body }),
  });

async function setUp(
  scopes = "read write:reports",
  rules: readonly InstanceRule[] = [],
) {
  const backend = recordingBackend();
  const on = api({
    ...testConfig,
    instance: { ...testConfig.instance, rules },
    allowWrites: true,
    backend,
  });
  const token = await obtainAccessToken("authorization_code", scopes);
  return {
    backend,
    token,
    on,
    /** Send a form, as Tusky does. */
    report: (...fields: readonly [string, string][]) =>
      on(
        post(token, new URLSearchParams([["account_id", ALICE_ID], ...fields])),
      ),
  };
}

describe("POST /api/v1/reports", () => {
  beforeEach(resetDb);

  it("gives the report to the backend, and answers it", async () => {
    const { backend, report } = await setUp();
    const response = await report(
      ["status_ids[]", "12"],
      ["status_ids[]", "11"],
      ["status_ids[]", "12"],
      ["comment", "Sells pills"],
      ["category", "spam"],
      ["forward", "true"],
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: "7",
      action_taken: false,
      action_taken_at: null,
      category: "spam",
      comment: "Sells pills",
      forwarded: true,
      created_at: "2027-01-15T08:00:00.000Z",
      status_ids: ["12", "11"],
      rule_ids: null,
      target_account: { id: ALICE_ID, display_name: "Alice" },
    });
    expect(backend.reports).toEqual([
      {
        actor: ALICE,
        statusIds: ["12", "11"],
        comment: "Sells pills",
        category: "spam",
        forward: true,
      },
    ]);
  });

  it("is not forwarded unless the app asks for it", async () => {
    const { backend, report } = await setUp();
    for (const fields of [[], [["forward", "false"]], [["forward", ""]]]) {
      const response = await report(...(fields as [string, string][]));
      expect(await response.json()).toMatchObject({
        forwarded: false,
        category: "other",
        comment: "",
        status_ids: [],
      });
    }
    expect(backend.reports).toEqual([KEPT, KEPT, KEPT]);
  });

  it("reads the parameters from the query, as Ice Cubes sends them", async () => {
    const { backend, on, token } = await setUp();
    const query = new URLSearchParams({
      account_id: ALICE_ID,
      "status_ids[]": "12",
      comment: "Rude",
    });
    expect((await on(post(token, undefined, `?${query}`))).status).toBe(200);
    expect(backend.reports).toEqual([
      { ...KEPT, statusIds: ["12"], comment: "Rude" },
    ]);
  });

  it.each([
    ["a comment that is too long", [["comment", "é".repeat(1001)]]],
    ["a category that is not known", [["category", "dull"]]],
    ["a rule, because the server has none", [["category", "violation"]]],
    ["the id of a rule", [["rule_ids[]", "1"]]],
    [
      "too many posts",
      [...Array(41).keys()].map((i) => ["status_ids[]", `${i}`]),
    ],
  ])("refuses %s", async (_name, fields) => {
    const { backend, report } = await setUp();
    const response = await report(...(fields as [string, string][]));
    expect(response.status).toBe(422);
    expect(backend.reports).toEqual([]);
  });

  it("names the rules of the site that the account broke", async () => {
    const { backend, report } = await setUp(undefined, [
      { text: "Be kind" },
      { text: "No spam" },
    ]);
    // The rules decide, also when the app sends another category or none.
    for (const fields of [[["category", "violation"]], []]) {
      const response = await report(
        ...(fields as [string, string][]),
        ["rule_ids[]", "2"],
        ["rule_ids[]", "1"],
      );
      expect(await response.json()).toMatchObject({
        category: "violation",
        rule_ids: ["2", "1"],
      });
    }
    const violation = { ...KEPT, category: "violation" };
    expect(backend.reports).toEqual([violation, violation]);

    for (const fields of [
      [["category", "violation"]],
      [["rule_ids[]", "3"]],
      [
        ["rule_ids[]", "1"],
        ["rule_ids[]", "3"],
      ],
    ]) {
      const response = await report(...(fields as [string, string][]));
      expect(response.status).toBe(422);
    }
    expect(backend.reports).toHaveLength(2);
  });

  it("counts the characters of a comment, not its UTF-16 units", async () => {
    const { report } = await setUp();
    expect((await report(["comment", "🐔".repeat(1000)])).status).toBe(200);
  });

  it("is refused without writes on, a token, an account or the scope", async () => {
    const { backend, on, token } = await setUp("read write");
    const status = async (
      handler: typeof on,
      bearer: string,
      account_id = ALICE_ID,
    ) =>
      (await handler(post(bearer, new URLSearchParams({ account_id })))).status;
    expect(await status(api({ ...testConfig, backend }), token)).toBe(404);
    expect(await status(on, "wrong")).toBe(401);
    const app = await obtainAccessToken("client_credentials", "read write");
    expect(await status(on, app)).toBe(422);
    const other = await obtainAccessToken(
      "authorization_code",
      "read write:statuses",
    );
    expect(await status(on, other)).toBe(403);
    // The owner, and an id that is no account.
    expect(await status(on, token, "1")).toBe(403);
    expect(await status(on, token, "nope")).toBe(404);
    expect(backend.reports).toEqual([]);
    expect(await status(on, token)).toBe(200);
  });

  it("answers 404 for what the backend cannot report", async () => {
    const { on, token } = await setUp();
    const account_id = encodeRemoteAccountId("https://127.0.0.1/users/x");
    const response = await on(post(token, new URLSearchParams({ account_id })));
    expect(response.status).toBe(404);
  });
});
