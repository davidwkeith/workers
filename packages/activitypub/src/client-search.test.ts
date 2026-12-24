import { describe, expect, it } from "vitest";

import {
  postMatches,
  queryWords,
  rankAccount,
  wordFilter,
} from "./client-search.js";

describe("rankAccount", () => {
  const zoe = {
    actor: "https://friend.example/users/zoe",
    username: "Zoe",
    name: "Zoé Martin",
    url: "https://friend.example/@Zoe",
  };

  it("ranks an account that is named exactly first", () => {
    for (const q of [
      "@zoe@friend.example",
      "zoe@friend.example",
      "acct:Zoe@friend.example",
      " @ZOE@Friend.Example ",
      zoe.actor,
      zoe.url,
    ]) {
      expect(rankAccount(q, zoe), q).toBe(0);
    }
  });

  it("then a whole name, a start, and any part", () => {
    expect(rankAccount("@zoe", zoe)).toBe(1);
    expect(rankAccount("zoe martin", zoe)).toBe(1);
    expect(rankAccount("zo", zoe)).toBe(2);
    expect(rankAccount("friend.example", zoe)).toBe(3);
    expect(rankAccount("martin zoe", zoe)).toBe(3);
  });

  it("does not match something else", () => {
    for (const q of ["", "@", "bob", "zoe bob", "zoe@other.example"]) {
      expect(rankAccount(q, zoe), q).toBeNull();
    }
    expect(rankAccount("https://friend.example/users/zo", zoe)).toBeNull();
  });

  it("reads the handle from the IRI when no profile is cached", () => {
    const bare = { username: null, name: null, url: null };
    const actor = "https://friend.example/@bob";
    expect(rankAccount("@bob@friend.example", { actor, ...bare })).toBe(0);
    expect(rankAccount("x", { actor: "not a url", ...bare })).toBeNull();
  });
});

describe("postMatches", () => {
  const post = {
    summary: "Food",
    content:
      '<p>Fig &amp; walnut <b>jam</b></p><p>don&#39;t burn it <a href="https://x.example/hidden">#<span>Cooking</span></a></p>',
  };

  it("finds words in the text that a reader sees", () => {
    for (const q of [
      "jam",
      "FIG jam",
      "food",
      "don't",
      "#cooking",
      "& walnut",
    ]) {
      expect(postMatches(queryWords(q), post), q).toBe(true);
    }
  });

  it("does not look inside the markup, or match only some words", () => {
    for (const q of ["hidden", "span", "href", "fig plum", ""]) {
      expect(postMatches(queryWords(q), post), q).toBe(false);
    }
    // The end of a paragraph is not in the middle of a word.
    expect(postMatches(queryWords("jamdon"), post)).toBe(false);
  });

  it("does not fail on odd input", () => {
    expect(postMatches(["jam"], { content: "a < b jam" })).toBe(true);
    expect(postMatches(["jam"], { content: "<p>jam</p><b" })).toBe(true);
    expect(postMatches(["a"], { content: 5, name: null })).toBe(false);
    expect(postMatches(["&#x110000;"], { content: "&#x110000;" })).toBe(true);
  });
});

describe("wordFilter", () => {
  it("tests plain words, without a tag or mention sign", () => {
    expect(wordFilter(["#jam", "@bob"])).toEqual({
      sql: " AND instr(lower(json), ?) > 0 AND instr(lower(json), ?) > 0",
      params: ["jam", "bob"],
    });
  });

  it("tries the usual casings of a word that SQLite cannot fold", () => {
    expect(wordFilter(["éclair"]).params).toEqual([
      "éclair",
      "ÉCLAIR",
      "Éclair",
    ]);
  });

  it("gives no test for a word that can be written in another way", () => {
    expect(wordFilter(["don't", "a&b", "#", 'x"'])).toEqual({
      sql: "",
      params: [],
    });
  });
});
