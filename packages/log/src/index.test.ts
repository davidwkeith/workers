import { describe, it, expect, vi } from "vitest";
import {
  consoleLogger,
  hostFromUrl,
  noopLogger,
  withContext,
  type ConsoleLike,
  type Logger,
} from "./index.js";

function spySink(): ConsoleLike & {
  records: { level: string; line: string }[];
} {
  const records: { level: string; line: string }[] = [];
  const push = (level: string) => (line: unknown) =>
    records.push({ level, line: String(line) });
  return {
    records,
    debug: push("debug"),
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
  };
}

describe("noopLogger", () => {
  it("accepts calls at every level and returns nothing", () => {
    expect(noopLogger.debug("x")).toBeUndefined();
    expect(noopLogger.info("x", { a: 1 })).toBeUndefined();
    expect(noopLogger.warn("x")).toBeUndefined();
    expect(noopLogger.error("x", { b: 2 })).toBeUndefined();
  });
});

describe("consoleLogger", () => {
  it("emits one JSON record per call with level, event, time and fields", () => {
    const sink = spySink();
    const logger = consoleLogger({
      console: sink,
      now: () => "2026-06-03T00:00:00.000Z",
    });
    logger.warn("webmention.ssrf.blocked", {
      reason: "blocked_host",
      host: "169.254.169.254",
    });
    expect(sink.records).toHaveLength(1);
    expect(sink.records[0]?.level).toBe("warn");
    expect(JSON.parse(sink.records[0]?.line ?? "")).toEqual({
      level: "warn",
      event: "webmention.ssrf.blocked",
      time: "2026-06-03T00:00:00.000Z",
      reason: "blocked_host",
      host: "169.254.169.254",
    });
  });

  it("routes each level to the matching console method", () => {
    const sink = spySink();
    const logger = consoleLogger({ console: sink });
    logger.debug("a");
    logger.info("b");
    logger.warn("c");
    logger.error("d");
    expect(sink.records.map((r) => r.level)).toEqual([
      "debug",
      "info",
      "warn",
      "error",
    ]);
  });

  it("drops records below minLevel", () => {
    const sink = spySink();
    const logger = consoleLogger({ console: sink, minLevel: "warn" });
    logger.debug("a");
    logger.info("b");
    logger.warn("c");
    logger.error("d");
    expect(sink.records.map((r) => r.level)).toEqual(["warn", "error"]);
  });

  it("merges base fields, with per-call fields winning on collision", () => {
    const sink = spySink();
    const logger = consoleLogger({
      console: sink,
      base: { service: "wm", env: "prod" },
      now: () => "t",
    });
    logger.info("evt", { env: "staging", n: 1 });
    expect(JSON.parse(sink.records[0]?.line ?? "")).toEqual({
      level: "info",
      event: "evt",
      time: "t",
      service: "wm",
      env: "staging",
      n: 1,
    });
  });

  it("never lets a field named level/event/time clobber the envelope", () => {
    const sink = spySink();
    const logger = consoleLogger({
      console: sink,
      base: { level: "bogus-from-base", n: 1 },
      now: () => "t",
    });
    logger.warn("evt", { event: "bogus-from-fields", time: "bogus", n: 2 });
    expect(JSON.parse(sink.records[0]?.line ?? "")).toEqual({
      level: "warn",
      event: "evt",
      time: "t",
      n: 2,
    });
  });

  it("never throws on a non-serializable field; emits a fallback record", () => {
    const sink = spySink();
    const logger = consoleLogger({ console: sink, now: () => "t" });
    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(() => logger.info("evt", { circular })).not.toThrow();
    expect(() => logger.warn("evt", { big: 1n })).not.toThrow();
    // Both fall back to an error-level serialization_failed record.
    expect(sink.records.map((r) => r.level)).toEqual(["error", "error"]);
    const parsed = JSON.parse(sink.records[0]?.line ?? "");
    expect(parsed.event).toBe("log.serialization_failed");
    expect(parsed.failedEvent).toBe("evt");
    expect(typeof parsed.error).toBe("string");
  });

  it("omits undefined-valued fields via JSON serialization", () => {
    const sink = spySink();
    const logger = consoleLogger({ console: sink, now: () => "t" });
    logger.info("evt", { host: undefined, kept: "yes" });
    const parsed = JSON.parse(sink.records[0]?.line ?? "");
    expect(parsed).not.toHaveProperty("host");
    expect(parsed.kept).toBe("yes");
  });
});

// https://console.spec.whatwg.org/#logger
describe("the console standard", () => {
  it("passes each record as one argument, so no format specifier is read", () => {
    const calls: unknown[][] = [];
    const push = (...args: unknown[]) => void calls.push(args);
    const sink = { debug: push, info: push, warn: push, error: push };
    const logger = consoleLogger({ console: sink, now: () => "t" });
    logger.warn("evt", { text: "%s %d %i %f %o %O %c %%" });
    logger.error("evt", { text: "%s", big: 1n });
    expect(calls.map((args) => args.length)).toEqual([1, 1]);
    expect(JSON.parse(String(calls[0]?.[0])).text).toBe(
      "%s %d %i %f %o %O %c %%",
    );
  });

  it("accepts the global console as a Logger", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const logger: Logger = console;
    logger.warn("evt", { a: 1 });
    expect(warn.mock.calls).toEqual([["evt", { a: 1 }]]);
    warn.mockRestore();
  });
});

describe("withContext", () => {
  it("merges bound context into every record", () => {
    const inner = consoleLogger({
      console: spySink(),
      now: () => "t",
    });
    const debug = vi.spyOn(inner, "debug");
    const bound = withContext(inner, { requestId: "r1" });
    bound.debug("evt", { a: 1 });
    expect(debug).toHaveBeenCalledWith("evt", { requestId: "r1", a: 1 });
  });

  it("lets per-call fields override the bound context", () => {
    const sink = spySink();
    const bound = withContext(
      consoleLogger({ console: sink, now: () => "t" }),
      {
        requestId: "r1",
      },
    );
    bound.info("evt", { requestId: "r2" });
    expect(JSON.parse(sink.records[0]?.line ?? "").requestId).toBe("r2");
  });
});

describe("hostFromUrl", () => {
  it("returns the host (with non-default port) and nothing else", () => {
    expect(hostFromUrl("https://blog.example/post?secret=1#x")).toBe(
      "blog.example",
    );
    expect(hostFromUrl("http://169.254.169.254:8080/latest/meta-data")).toBe(
      "169.254.169.254:8080",
    );
  });

  it("returns undefined for an unparseable URL", () => {
    expect(hostFromUrl("not a url")).toBeUndefined();
  });
});
