import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { signJwt } from "./auth.js";
import { createAtprotoPds, type AtprotoPdsEnv } from "./index.js";

const testEnv = env as unknown as AtprotoPdsEnv;
const PASSWORD = "correct horse battery staple";
const SECRET = "jwt-signing-secret";

interface Tokens {
  readonly accessJwt: string;
  readonly refreshJwt: string;
}

function account(host: string, password = PASSWORD) {
  const handler = createAtprotoPds({
    baseUrl: `https://${host}`,
    password,
    jwtSecret: SECRET,
  });
  const call = (
    method: string,
    name: string,
    headers: Record<string, string>,
    body?: unknown,
  ) =>
    handler(
      new Request(`https://${host}/xrpc/com.atproto.server.${name}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      testEnv,
      {} as ExecutionContext,
    );
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  return {
    signIn: (secret = password, address = "192.0.2.1") =>
      call(
        "POST",
        "createSession",
        { "cf-connecting-ip": address },
        { identifier: host, password: secret },
      ),
    tokens: async (response: Response | Promise<Response>): Promise<Tokens> => {
      const answer = await response;
      expect(answer.status).toBe(200);
      return answer.json();
    },
    use: async (token: string) =>
      (await call("GET", "getSession", bearer(token))).status,
    refresh: (token: string) => call("POST", "refreshSession", bearer(token)),
    end: async (token: string) =>
      (await call("POST", "deleteSession", bearer(token))).status,
    sql: (statement: string, ...values: (string | number)[]) =>
      runInDurableObject(
        testEnv.REPO.get(testEnv.REPO.idFromName(host)),
        (_instance, state) =>
          state.storage.sql.exec(statement, ...values).toArray(),
      ),
  };
}

describe("sessions", () => {
  it("gives a new refresh token each time", async () => {
    const pds = account("rotate.example");
    const first = await pds.tokens(pds.signIn());
    const second = await pds.tokens(pds.refresh(first.refreshJwt));
    const third = await pds.tokens(pds.refresh(second.refreshJwt));
    expect(new Set([first, second, third].map((t) => t.refreshJwt)).size).toBe(
      3,
    );
    expect(await pds.use(third.accessJwt)).toBe(200);
    // An access token goes on until its own end.
    expect(await pds.use(first.accessJwt)).toBe(200);
  });

  it("takes the refresh token before the current one for some time", async () => {
    const pds = account("grace.example");
    const first = await pds.tokens(pds.signIn());
    // The answer to this one is lost.
    await pds.tokens(pds.refresh(first.refreshJwt));
    const again = await pds.tokens(pds.refresh(first.refreshJwt));
    await pds.tokens(pds.refresh(again.refreshJwt));
  });

  it("gives requests at the same time the same session", async () => {
    const pds = account("parallel.example");
    const first = await pds.tokens(pds.signIn());
    const answers = await Promise.all(
      [1, 2, 3].map(() => pds.tokens(pds.refresh(first.refreshJwt))),
    );
    for (const { accessJwt } of answers) {
      expect(await pds.use(accessJwt)).toBe(200);
    }
    await pds.tokens(pds.refresh(answers[2]!.refreshJwt));
  });

  it("ends the session when an old refresh token comes back", async () => {
    const pds = account("reuse.example");
    const first = await pds.tokens(pds.signIn());
    const other = await pds.tokens(pds.signIn());
    const second = await pds.tokens(pds.refresh(first.refreshJwt));
    await pds.sql("UPDATE sessions SET rotated_at = 0");

    expect((await pds.refresh(first.refreshJwt)).status).toBe(401);
    expect((await pds.refresh(second.refreshJwt)).status).toBe(401);
    expect(await pds.use(second.accessJwt)).toBe(401);
    expect(await pds.use(other.accessJwt)).toBe(200);
  });

  it("ends with deleteSession, which needs the refresh token", async () => {
    const pds = account("delete.example");
    const { accessJwt, refreshJwt } = await pds.tokens(pds.signIn());
    expect(await pds.end(accessJwt)).toBe(401);
    expect(await pds.use(accessJwt)).toBe(200);

    expect(await pds.end(refreshJwt)).toBe(200);
    expect(await pds.use(accessJwt)).toBe(401);
    expect((await pds.refresh(refreshJwt)).status).toBe(401);
    expect(await pds.end(refreshJwt)).toBe(401);
  });

  it("ends with a change of the password", async () => {
    const host = "changed.example";
    const pds = account(host);
    const { accessJwt, refreshJwt } = await pds.tokens(pds.signIn());
    const changed = account(host, "another password");
    expect(await changed.use(accessJwt)).toBe(401);
    expect((await changed.refresh(refreshJwt)).status).toBe(401);
    const next = await changed.tokens(changed.signIn());
    expect(await changed.use(next.accessJwt)).toBe(200);
  });

  it("refuses a token that names no session", async () => {
    const host = "no-session.example";
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt(SECRET, {
      sub: `did:web:${host}`,
      scope: "com.atproto.access",
      iat: now,
      exp: now + 60,
    });
    expect(await account(host).use(token)).toBe(401);
  });

  it("removes the sessions that expired", async () => {
    const pds = account("expired.example");
    await pds.tokens(pds.signIn());
    await pds.sql("UPDATE sessions SET expires_at = 1");
    await pds.tokens(pds.signIn());
    expect(await pds.sql("SELECT id FROM sessions")).toHaveLength(1);
  });
});

describe("wrong passwords", () => {
  const statuses = async (attempts: Promise<Response>[]) =>
    (await Promise.all(attempts)).map(({ status }) => status);

  it("has a limit for one address, for some minutes", async () => {
    const pds = account("limit.example");
    const { accessJwt } = await pds.tokens(pds.signIn());
    const tries = await statuses(
      Array.from({ length: 12 }, () => pds.signIn("wrong")),
    );
    expect(tries.filter((status) => status === 401)).toHaveLength(10);
    expect(tries.filter((status) => status === 429)).toHaveLength(2);

    const refused = await pds.signIn();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "RateLimitExceeded" });
    // Another address, and a session that is there, go on.
    expect((await pds.signIn(PASSWORD, "192.0.2.2")).status).toBe(200);
    expect(await pds.use(accessJwt)).toBe(200);

    await pds.sql("UPDATE login_attempts SET at = 0");
    expect((await pds.signIn()).status).toBe(200);
  });

  it("does not count the ones before a good sign-in", async () => {
    const pds = account("typo.example");
    for (let round = 0; round < 3; round++) {
      await statuses(Array.from({ length: 6 }, () => pds.signIn("wrong")));
      expect((await pds.signIn()).status).toBe(200);
    }
  });

  it("has a limit for all addresses together", async () => {
    const pds = account("many.example");
    const tries = await statuses(
      Array.from({ length: 105 }, (_, index) =>
        pds.signIn("wrong", `198.51.100.${index}`),
      ),
    );
    expect(tries.filter((status) => status === 401)).toHaveLength(100);
    expect((await pds.signIn()).status).toBe(429);
  });
});
