import { describe, expect, it } from "vitest";

import type { RouteContext } from "./handler.js";
import { asBoolean, asList, readParams } from "./params.js";

const read = (path: string, init?: RequestInit) => {
  const request = new Request(`https://owner.example/${path}`, init);
  return readParams({ request, url: new URL(request.url) } as RouteContext);
};

const form = (body: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body,
});

describe("readParams", () => {
  it("reads the query, and the body over it", async () => {
    expect(await read("?a=1&b=2", form("b=3"))).toEqual({ a: "1", b: "3" });
    expect(
      await read("?a=1&b=2", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ b: [true] }),
      }),
    ).toEqual({ a: "1", b: [true] });
  });

  it("puts a list together", async () => {
    expect(await read("?c[]=x&c[]=y")).toEqual({ c: ["x", "y"] });
  });

  it.each([
    "k[][a]=1&k[][b]=2&k[][a]=3",
    "k[0][a]=1&k[0][b]=2&k[1][a]=3",
    "k[0][a]=1&k[1][a]=3&k[0][b]=2",
  ])("puts the rows of %s together", async (body) => {
    expect(await read("", form(body))).toEqual({
      k: [{ a: "1", b: "2" }, { a: "3" }],
    });
  });

  it.each(["{", "[1]", "null"])("has none for the JSON %j", async (body) => {
    const init = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    };
    expect(await read("?a=1", init)).toEqual({ a: "1" });
  });

  it("takes no name as something special", async () => {
    const params = await read("?__proto__[x]=1&constructor=2");
    expect(params["constructor"]).toBe("2");
    expect(({} as Record<string, unknown>)["x"]).toBe(undefined);
  });
});

describe("asBoolean", () => {
  it.each([
    [false, false],
    ["0", false],
    ["FALSE", false],
    ["off", false],
    [0, false],
    [true, true],
    ["1", true],
    ["true", true],
    ["", undefined],
    [null, undefined],
  ])("reads %j as %j", (value, result) => {
    expect(asBoolean(value)).toBe(result);
  });
});

describe("asList", () => {
  it.each([
    [["a"], ["a"]],
    [{ 0: "a", 1: "b" }, ["a", "b"]],
    ["a", ["a"]],
    [undefined, []],
    [null, []],
  ])("reads %j as %j", (value, result) => {
    expect(asList(value)).toEqual(result);
  });
});
