import { describe, expect, it, vi } from "vitest";

import {
  errorResponse,
  invalidRequest,
  isValidNsid,
  isValidRecordKey,
  XrpcError,
} from "./xrpc.js";

describe("XRPC helpers", () => {
  it("renders an XrpcError as the standard envelope", async () => {
    const res = errorResponse(invalidRequest("bad"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "InvalidRequest",
      message: "bad",
    });
  });

  it("maps unknown errors to 500", async () => {
    const res = errorResponse(new Error("boom"));
    expect(res.status).toBe(500);
    expect((await res.json()) as { error: string }).toMatchObject({
      error: "InternalServerError",
    });
  });

  it("logs the underlying error before mapping it to a generic 500", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = errorResponse(new TypeError("something broke internally"));
    expect(res.status).toBe(500);
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining("unhandled XRPC error"),
      expect.any(TypeError),
    );
    spy.mockRestore();
  });

  it("does not log for an expected XrpcError", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    errorResponse(invalidRequest("bad"));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("carries status and error name", () => {
    const err = new XrpcError(403, "Forbidden", "nope");
    expect(err.status).toBe(403);
    expect(err.errorName).toBe("Forbidden");
  });

  it("validates NSIDs", () => {
    expect(isValidNsid("app.bsky.feed.post")).toBe(true);
    expect(isValidNsid("com.atproto.repo.createRecord")).toBe(true);
    expect(isValidNsid("nope")).toBe(false);
    // Fewer than three segments is not a valid NSID (authority needs ≥2).
    expect(isValidNsid("app.bsky")).toBe(false);
    // Hyphens are allowed inside authority segments, but not at their edges...
    expect(isValidNsid("com.ex-ample.fooBar")).toBe(true);
    expect(isValidNsid("com.-example.foo")).toBe(false);
    // ...and the final name segment may not contain a hyphen at all.
    expect(isValidNsid("com.example.foo-bar")).toBe(false);
    // As in a domain name, a segment can start with a digit, but not the
    // top-level domain (which is first here) and not the name.
    expect(isValidNsid("com.4example.foo")).toBe(true);
    expect(isValidNsid("4com.example.foo")).toBe(false);
    expect(isValidNsid("com.example.4foo")).toBe(false);
    // Empty segments and leading/trailing dots are rejected.
    expect(isValidNsid("com..foo")).toBe(false);
    expect(isValidNsid(".com.example.foo")).toBe(false);
    expect(isValidNsid("com.example.foo.")).toBe(false);
    // A single segment may not exceed 63 chars (here the name segment is 64).
    expect(isValidNsid(`com.example.${"a".repeat(64)}`)).toBe(false);
    expect(isValidNsid(`com.example.${"a".repeat(63)}`)).toBe(true);
    // The whole NSID may not exceed 317 chars (here 5×60 + 20 + dots = 325).
    const tooLong = [
      "a".repeat(60),
      "a".repeat(60),
      "a".repeat(60),
      "a".repeat(60),
      "a".repeat(60),
      "a".repeat(20),
    ].join(".");
    expect(isValidNsid(tooLong)).toBe(false);
  });

  it("validates record keys", () => {
    expect(isValidRecordKey("3jui7kd54zh2y")).toBe(true);
    expect(isValidRecordKey("self")).toBe(true);
    expect(isValidRecordKey(".")).toBe(false);
    expect(isValidRecordKey("has space")).toBe(false);
  });
});
