import { describe, expect, it } from "vitest";

import { makeOwner } from "../test/owner.js";

/** The number of posts in each week, from the real Durable Object. */

const WEEK = 7 * 24 * 60 * 60 * 1000;

describe("weeklyPosts", () => {
  it("counts the public posts of each week, and nothing else", async () => {
    const { backend, sql } = await makeOwner();
    const now = Date.now();
    const since = now - 3 * WEEK;
    const post = async (visibility: "public" | "private", at: number) => {
      const entry = await backend.publishStatus!({
        status: crypto.randomUUID(),
        visibility,
      });
      if ("refused" in entry) throw new Error(entry.message);
      await sql(
        `UPDATE outbox SET published_at = ?
           WHERE seq = (SELECT MAX(seq) FROM outbox)`,
        at,
      );
      return entry.id;
    };
    expect(await backend.weeklyPosts!(since)).toEqual([]);

    await post("public", since - 1);
    await post("public", since);
    await post("public", since + WEEK - 1);
    // Nothing in the second week.
    await post("public", since + 2 * WEEK);
    await post("private", since + 2 * WEEK);
    // An event can have a date that is still to come.
    await post("public", now + WEEK);
    expect(await backend.weeklyPosts!(since)).toEqual([2, 0, 1]);

    // A deleted post does not count, and its `Delete` does not either.
    const [deleted] = await sql<{ id: string }>(
      `SELECT json_extract(json, '$.object.id') AS id FROM outbox
         WHERE published_at = ?`,
      since,
    );
    await sql(
      `INSERT INTO outbox (id, json, published_at) VALUES ('d', ?, ?)`,
      JSON.stringify({ type: "Delete", object: deleted!.id }),
      since + 1,
    );
    expect(await backend.weeklyPosts!(since)).toEqual([1, 0, 1]);
  });
});
