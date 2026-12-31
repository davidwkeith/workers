import { describe, expect, it } from "vitest";

import { activeFilters, filterResults } from "./filter-match.js";
import type { FilterRecord } from "./filter-store.js";

const NOW = Date.UTC(2026, 11, 25);

const filter = (fields: Partial<FilterRecord> = {}): FilterRecord => ({
  id: 1,
  title: "Sport",
  context: ["home"],
  action: "warn",
  expiresAt: null,
  keywords: [],
  statuses: [],
  ...fields,
});

/** What of `text` a filter with this one keyword matches. */
function matched(text: string, keyword: string, wholeWord: boolean): unknown {
  const filters = activeFilters(
    [filter({ keywords: [{ id: 1, keyword, wholeWord }] })],
    NOW,
  );
  const [result] = filterResults(filters, () => text, ["1"]);
  return result?.["keyword_matches"];
}

describe("filterResults", () => {
  it.each([
    ["I like football.", "foot", ["foot"]],
    ["I like football.", "FOOTball", ["football"]],
    ["1 + 1 = 2", "1 + 1", ["1 + 1"]],
    ["any text", ".*", undefined],
  ])("finds a part of a word in %j: %j", (text, keyword, result) => {
    expect(matched(text, keyword, false)).toEqual(result);
  });

  it.each([
    ["I like football.", "foot", undefined],
    ["My foot hurts", "foot", ["foot"]],
    ["a (foot)", "foot", ["foot"]],
    ["foot_ball", "foot", undefined],
    // Letters outside ASCII are letters too.
    ["El año pasado", "a", undefined],
    ["Die Straße", "Stra", undefined],
    ["Новый год", "год", ["год"]],
    ["Новый годовой", "год", undefined],
    // An end that is not a letter needs nothing beside it.
    ["Read #web now", "#web", ["#web"]],
    ["Read #website now", "#web", undefined],
    ["yes:-)", ":-)", [":-)"]],
  ])("finds only a whole word in %j: %j", (text, keyword, result) => {
    expect(matched(text, keyword, true)).toEqual(result);
  });

  it.each([
    ["ΟΔΟΣ", "οδος"],
    ["οδος", "ΟΔΟΣ"],
    ["STRASSE und Straße", "straße"],
    ["\u212Aelvin", "kelvin"],
  ])("takes upper and lower case as the same in %j: %j", (text, keyword) => {
    expect(matched(text, keyword, true)).toHaveLength(1);
  });

  it("compares a post with many keywords", () => {
    const keywords = Array.from({ length: 20_000 }, (_, id) => ({
      id,
      keyword: `keyword number ${id}`,
      wholeWord: true,
    }));
    const filters = activeFilters([filter({ keywords })], NOW);
    const match = (text: string) =>
      filterResults(filters, () => text, ["1"])[0]?.["keyword_matches"];
    expect(match("nothing here")).toBeUndefined();
    expect(match("see Keyword number 19999.")).toEqual([
      "Keyword number 19999",
    ]);
  });

  it("gives one result for each filter, with what matched first", () => {
    const filters = activeFilters(
      [
        filter({
          keywords: [
            { id: 1, keyword: "goal", wholeWord: true },
            { id: 2, keyword: "ball", wholeWord: false },
          ],
        }),
        filter({ id: 2, keywords: [{ id: 3, keyword: "x", wholeWord: true }] }),
        filter({ id: 3, keywords: [{ id: 4, keyword: "A", wholeWord: true }] }),
      ],
      NOW,
    );
    const results = filterResults(filters, () => "A football goal", ["1"]);
    expect(
      results.map((result) => [
        (result["filter"] as Record<string, unknown>)["id"],
        result["keyword_matches"],
      ]),
    ).toEqual([
      ["1", ["ball"]],
      ["3", ["A"]],
    ]);
  });

  it("takes the first keyword of two that match at the same place", () => {
    const match = (...keywords: string[]) =>
      filterResults(
        activeFilters(
          [
            filter({
              keywords: keywords.map((keyword, id) => ({
                id,
                keyword,
                wholeWord: false,
              })),
            }),
          ],
          NOW,
        ),
        () => "Football",
        ["1"],
      )[0]?.["keyword_matches"];
    expect(match("ball", "foot", "football")).toEqual(["Foot"]);
    expect(match("football", "foot")).toEqual(["Football"]);
  });

  it("matches a post by its id, without its text", () => {
    const filters = activeFilters(
      [filter({ statuses: [{ id: 5, statusId: "42" }] })],
      NOW,
    );
    const text = () => {
      throw new Error("not needed");
    };
    expect(filterResults(filters, text, ["41", "42"])).toEqual([
      {
        filter: {
          id: "1",
          title: "Sport",
          context: ["home"],
          expires_at: null,
          filter_action: "warn",
        },
        keyword_matches: null,
        status_matches: ["42"],
      },
    ]);
    expect(filterResults(filters, text, ["43"])).toEqual([]);
  });

  it("matches nothing with a filter that has no keyword and no post", () => {
    const filters = activeFilters([filter()], NOW);
    expect(filterResults(filters, () => "any text", ["1"])).toEqual([]);
  });
});

describe("activeFilters", () => {
  it("leaves out a filter from the moment that it expires", () => {
    const expiring = [filter({ expiresAt: NOW })];
    expect(activeFilters(expiring, NOW - 1)).toHaveLength(1);
    expect(activeFilters(expiring, NOW)).toEqual([]);
  });
});
