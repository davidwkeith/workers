import { env } from "cloudflare:test";
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
} from "@cloudflare/workers-types";
import { describe, expect, it, vi } from "vitest";
import { createD1Inbox } from "./inbox.js";
import { createD1SentLog } from "./sent-log.js";

const db = (env as unknown as { WEBMENTION_INBOX: D1Database })
  .WEBMENTION_INBOX;

/**
 * A view of `db` that counts the requests to it and the rows that they read. It is
 * a database of its own for the store, so that no other test made the tables in it.
 */
function counted(db: D1Database) {
  const count = { trips: 0, rows: 0 };
  /** Count one request. */
  const sent = async <T>(answer: Promise<T>): Promise<T> => {
    count.trips += 1;
    const result = await answer;
    for (const part of [result].flat() as (Partial<D1Result> | null)[]) {
      count.rows += part?.meta?.rows_read ?? 0;
    }
    return result;
  };
  const watch = (statement: D1PreparedStatement): D1PreparedStatement => {
    const { bind } = statement;
    statement.bind = (...values) => watch(bind.apply(statement, values));
    for (const method of ["run", "all", "first"] as const) {
      const send = statement[method] as (...args: unknown[]) => Promise<object>;
      Object.assign(statement, {
        [method]: (...args: unknown[]) => sent(send.apply(statement, args)),
      });
    }
    return statement;
  };
  const view = {
    prepare: (sql: string) => watch(db.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) => sent(db.batch(statements)),
  } as D1Database;
  /** What `work` sends and reads. */
  const measure = async (work: () => Promise<unknown>) => {
    Object.assign(count, { trips: 0, rows: 0 });
    await work();
    return { ...count };
  };
  const trips = async (work: () => Promise<unknown>) =>
    (await measure(work)).trips;
  return { view, measure, trips };
}

const mention = {
  source: "https://a.example/p",
  target: "https://example.com/x",
  verifiedAt: 1,
};

describe("the requests to the database", () => {
  it("are one for each read of an inbox, also the first", async () => {
    const { view, trips } = counted(db);
    // A Worker makes a new inbox for each request.
    const read = () => createD1Inbox(view, { table: "wm_trips" }).list();
    expect(await trips(read)).toBe(1);
    expect(await trips(read)).toBe(1);
  });

  it("are one for each write, after the tables are made", async () => {
    const { view, trips } = counted(db);
    const inbox = () => createD1Inbox(view, { table: "wm_trips_write" });
    expect(await trips(() => inbox().store(mention))).toBe(2);
    expect(await trips(() => inbox().store(mention))).toBe(1);
    expect(await inbox().list()).toHaveLength(1);
    expect(
      await trips(() => inbox().remove(mention.source, mention.target)),
    ).toBe(1);
  });

  it("are one for each use of the sent log", async () => {
    const { view, trips } = counted(db);
    const log = () => createD1SentLog(view, { table: "wm_trips_sent" });
    expect(await trips(() => log().listTargets(mention.source))).toBe(1);
    expect(
      await trips(() => log().record(mention.source, mention.target, 1)),
    ).toBe(1);
    expect(await log().listTargets(mention.source)).toEqual([mention.target]);
  });

  it("read only the mentions of a page, however many there are", async () => {
    const { view, measure } = counted(db);
    const inbox = createD1Inbox(view, { table: "wm_rows" });
    await inbox.store(mention);
    await inbox.store({
      ...mention,
      source: "https://b.example/",
      verifiedAt: 9,
    });
    await db.batch(
      Array.from({ length: 300 }, (_, n) =>
        db
          .prepare(
            `INSERT INTO wm_rows (source, target, verified_at) VALUES ('s', ?1, 5)`,
          )
          .bind(`https://example.com/${n}`),
      ),
    );
    expect(
      (await inbox.list(mention.target)).map(({ verifiedAt }) => verifiedAt),
    ).toEqual([9, 1]);
    const { rows } = await measure(() => inbox.list(mention.target));
    expect(rows).toBeLessThan(6);
  });

  it("make the tables of each inbox in one database", async () => {
    const { view } = counted(db);
    for (const table of ["wm_first", "wm_second"]) {
      expect(await createD1Inbox(view, { table }).list()).toEqual([]);
    }
  });
});

describe("a table from an earlier version", () => {
  const legacy = async (table: string) => {
    await db.batch([
      db.prepare(
        `CREATE TABLE ${table} (source TEXT NOT NULL, target TEXT NOT NULL, ` +
          `verified_at INTEGER NOT NULL, PRIMARY KEY (source, target))`,
      ),
      db
        .prepare(`INSERT INTO ${table} VALUES (?1, ?2, ?3)`)
        .bind(mention.source, mention.target, mention.verifiedAt),
    ]);
    return counted(db);
  };

  it("gets the new columns one time, by two reads at the same moment", async () => {
    const { view, trips } = await legacy("wm_old_read");
    const inbox = () => createD1Inbox(view, { table: "wm_old_read" });
    const lists = await Promise.all([inbox().list(), inbox().list()]);
    expect(lists.map((list) => list.length)).toEqual([1, 1]);
    expect(await trips(() => inbox().list())).toBe(1);
    await inbox().store({ ...mention, content: "new" });
    expect((await inbox().list())[0]?.content).toBe("new");
    // The daily limit counts by the first one, and the list of a page reads by the
    // second one.
    const { results } = await db
      .prepare("PRAGMA index_list(wm_old_read)")
      .all<{ name: string }>();
    expect(results.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["wm_old_read_verified_at", "wm_old_read_target"]),
    );
  });

  it("gets the new columns by a write", async () => {
    const { view, trips } = await legacy("wm_old_write");
    const inbox = () => createD1Inbox(view, { table: "wm_old_write" });
    await inbox().store({ ...mention, content: "new" });
    expect((await inbox().list())[0]?.content).toBe("new");
    expect(await trips(() => inbox().list())).toBe(1);
  });

  it("keeps the error when a column cannot be added", async () => {
    const { view } = await legacy("wm_old_fails");
    const { prepare } = view;
    view.prepare = (sql) =>
      prepare(sql.startsWith("ALTER") ? "ALTER TABLE none ADD COLUMN a" : sql);
    const inbox = createD1Inbox(view, { table: "wm_old_fails" });
    await expect(inbox.store(mention)).rejects.toThrow(/none/);
    // It is not remembered as done.
    view.prepare = prepare;
    await inbox.store(mention);
  });
});

describe("a failure of the database", () => {
  it("is not remembered, so that the next use makes the tables", async () => {
    const { view } = counted(db);
    const inbox = () => createD1Inbox(view, { table: "wm_busy" });
    vi.spyOn(view, "batch").mockRejectedValueOnce(new Error("D1 is busy"));
    await expect(inbox().store(mention)).rejects.toThrow("D1 is busy");
    await inbox().store(mention);
    expect(await inbox().list()).toHaveLength(1);
  });

  it("goes to the first reader after one request", async () => {
    const { view, trips } = counted(db);
    const list = vi.spyOn(view, "batch");
    list.mockRejectedValue(new Error("D1 is busy"));
    const read = () => createD1Inbox(view, { table: "wm_busy_read" }).list();
    await trips(() => expect(read()).rejects.toThrow("D1 is busy"));
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("goes to the reader when the tables are there", async () => {
    const { view, trips } = counted(db);
    const inbox = () => createD1Inbox(view, { table: "wm_gone" });
    await inbox().list();
    await db.prepare("DROP TABLE wm_gone").run();
    expect(
      await trips(() =>
        expect(inbox().list()).rejects.toThrow(/no such table/),
      ),
    ).toBe(1);
  });
});
