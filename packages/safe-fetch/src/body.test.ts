import { describe, it, expect } from "vitest";
import {
  limitRequestBody,
  readBodyCapped,
  readBytesCapped,
  MAX_BODY_BYTES,
} from "./body.js";

describe("readBodyCapped", () => {
  it("returns the body text when under the cap", async () => {
    const response = new Response("hello world");
    expect(await readBodyCapped(response, 1024)).toBe("hello world");
  });

  it("rejects up front on a lying Content-Length over the cap", async () => {
    const response = new Response("small body", {
      headers: { "content-length": "999999999" },
    });
    expect(await readBodyCapped(response, 1024)).toBeNull();
  });

  it("aborts a streamed body once it exceeds the cap, ignoring a missing Content-Length", async () => {
    const chunk = new Uint8Array(600).fill(65);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const response = new Response(stream);
    expect(await readBodyCapped(response, 1000)).toBeNull();
  });

  it("defaults to MAX_BODY_BYTES (2 MB) when no cap is given", async () => {
    expect(MAX_BODY_BYTES).toBe(2 * 1024 * 1024);
    const response = new Response("ok");
    expect(await readBodyCapped(response)).toBe("ok");
  });
});

describe("limitRequestBody", () => {
  const post = (body: BodyInit, headers: Record<string, string> = {}) =>
    new Request("https://site.example/form?a=1", {
      method: "POST",
      headers,
      body,
      duplex: "half",
    } as RequestInit);
  const chunks = (count: number, onPull: () => void = () => undefined) =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        onPull();
        if (count-- > 0) controller.enqueue(new Uint8Array(100).fill(65));
        else controller.close();
      },
    });

  it("keeps a request whose body is in the limit", async () => {
    const request = limitRequestBody(
      post(new URLSearchParams({ name: "value" })),
      1024,
    );
    expect(request.url).toBe("https://site.example/form?a=1");
    expect(request.method).toBe("POST");
    expect((await request.formData()).get("name")).toBe("value");

    const exact = limitRequestBody(post("12345"), 5);
    expect(await exact.text()).toBe("12345");
  });

  it("reads a multipart body", async () => {
    const form = new FormData();
    form.set("file", new File(["hello"], "a.txt", { type: "text/plain" }));
    const read = await limitRequestBody(post(form), 1024).formData();
    expect(await (read.get("file") as File).text()).toBe("hello");
  });

  it("fails after the limit, and reads no more", async () => {
    let pulls = 0;
    const body = chunks(1000, () => pulls++);
    await expect(limitRequestBody(post(body), 250).text()).rejects.toThrow();
    expect(pulls).toBeLessThan(10);
  });

  it("fails on a stated length over the limit", async () => {
    const request = post("small", { "content-length": "999999" });
    await expect(limitRequestBody(request, 1024).json()).rejects.toThrow();
  });

  it("returns a request with no body as it is", () => {
    const request = new Request("https://site.example/");
    expect(limitRequestBody(request, 1)).toBe(request);
  });
});

describe("time limit", () => {
  it("gives up on a body that does not end", async () => {
    let cancelled = false;
    const slow = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([65]));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    const options = { timeoutMs: 20 };
    expect(await readBodyCapped(slow(), 1024, options)).toBeNull();
    expect(cancelled).toBe(true);
    expect(await readBytesCapped(slow(), 1024, options)).toBeNull();
  });
});

describe("readBytesCapped", () => {
  it("returns the raw bytes when under the cap", async () => {
    const response = new Response(new Uint8Array([1, 2, 3]));
    const bytes = await readBytesCapped(response, 1024);
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("returns null when the body exceeds the cap", async () => {
    const response = new Response(new Uint8Array(2000));
    expect(await readBytesCapped(response, 1024)).toBeNull();
  });
});
