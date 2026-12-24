import { describe, expect, it } from "vitest";

import {
  createPushApp,
  createVapidKey,
  fromBase64Url,
} from "../../../test/push-app.js";
import { base64Url } from "./encoding.js";
import {
  assertWebPushConfig,
  encryptPush,
  importPushKeys,
  openToken,
  sealToken,
  vapidHeaders,
  vapidPublicKey,
} from "./web-push.js";

const contact = "mailto:owner@owner.example";
const text = "Größe 👋";

async function keyPair(
  publicKey: string,
  privateKey: string,
): Promise<CryptoKeyPair> {
  const point = fromBase64Url(publicKey);
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: base64Url(point.slice(1, 33)),
    y: base64Url(point.slice(33)),
  };
  const algorithm = { name: "ECDH", namedCurve: "P-256" };
  return {
    publicKey: await crypto.subtle.importKey("jwk", jwk, algorithm, true, []),
    privateKey: await crypto.subtle.importKey(
      "jwk",
      { ...jwk, d: privateKey },
      algorithm,
      true,
      ["deriveBits"],
    ),
  };
}

describe("encryptPush", () => {
  it("gives the example of RFC 8291, Appendix A", async () => {
    const { body, headers } = await encryptPush(
      "When I grow up, I want to be a watermelon",
      {
        p256dh:
          "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        auth: "BTBZMqHH6r4Tts7J_aSIgg",
      },
      true,
      {
        salt: fromBase64Url("DGv6ra1nlYgDCS1FRnbzlw"),
        keyPair: await keyPair(
          "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
          "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
        ),
      },
    );
    expect(base64Url(body)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
    expect(headers).toEqual({ "content-encoding": "aes128gcm" });
  });

  it.each([true, false])(
    "encrypts for the app alone (standard: %s)",
    async (standard) => {
      const [app, other] = [await createPushApp(), await createPushApp()];
      const { body, headers } = await encryptPush(text, app.keys, standard);
      expect(await app.decrypt(new Headers(headers), body)).toBe(text);
      await expect(other.decrypt(new Headers(headers), body)).rejects.toThrow();
    },
  );

  it("never uses a key or a salt twice", async () => {
    const app = await createPushApp();
    const first = await encryptPush(text, app.keys, false);
    const second = await encryptPush(text, app.keys, false);
    expect(first.headers["crypto-key"]).not.toBe(second.headers["crypto-key"]);
    expect(first.headers["encryption"]).not.toBe(second.headers["encryption"]);
  });
});

describe("importPushKeys", () => {
  it("takes base64 with padding too", async () => {
    const { keys } = await createPushApp();
    const padded = `${keys.auth.replaceAll("-", "+").replaceAll("_", "/")}==`;
    expect(await importPushKeys({ ...keys, auth: padded })).not.toBeNull();
  });

  it("refuses keys that no message can be encrypted for", async () => {
    const { keys } = await createPushApp();
    const offCurve = new Uint8Array(65).fill(1);
    offCurve[0] = 4;
    for (const bad of [
      { ...keys, auth: "" },
      { ...keys, auth: base64Url(new Uint8Array(15)) },
      { ...keys, p256dh: "" },
      { ...keys, p256dh: "%%%" },
      { ...keys, p256dh: keys.auth },
      { ...keys, p256dh: base64Url(offCurve) },
    ]) {
      expect(await importPushKeys(bad)).toBeNull();
    }
  });
});

describe("vapidHeaders", () => {
  it.each([true, false])(
    "signs for one push service (standard: %s)",
    async (standard) => {
      const config = { privateKey: await createVapidKey(), contact };
      const now = Date.UTC(2026, 11, 24);
      const headers = await vapidHeaders(
        config,
        "https://push.example/send/device?x=1",
        standard,
        now,
      );
      const publicKey = vapidPublicKey(config);
      const authorization = headers["authorization"] ?? "";
      const token = standard
        ? /^vapid t=([^,]+),k=(.+)$/.exec(authorization)
        : /^WebPush (.+)$/.exec(authorization);
      if (standard) expect(token?.[2]).toBe(publicKey);
      else expect(headers["crypto-key"]).toBe(`p256ecdsa=${publicKey}`);

      const [header, claims, signature] = (token?.[1] ?? "").split(".");
      const json = (part = ""): unknown =>
        JSON.parse(new TextDecoder().decode(fromBase64Url(part)));
      expect(json(header)).toEqual({ typ: "JWT", alg: "ES256" });
      expect(json(claims)).toEqual({
        aud: "https://push.example",
        exp: now / 1000 + 12 * 60 * 60,
        sub: contact,
      });
      const key = await crypto.subtle.importKey(
        "raw",
        fromBase64Url(publicKey),
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      expect(
        await crypto.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          key,
          fromBase64Url(signature ?? ""),
          new TextEncoder().encode(`${header}.${claims}`),
        ),
      ).toBe(true);
    },
  );
});

describe("sealToken", () => {
  it("opens with the same key only, and hides the token", async () => {
    const config = { privateKey: await createVapidKey(), contact };
    const sealed = await sealToken(config, "secret-token");
    expect(sealed).not.toContain("secret-token");
    expect(await sealToken(config, "secret-token")).not.toBe(sealed);
    expect(await openToken(config, sealed)).toBe("secret-token");
    await expect(
      openToken({ privateKey: await createVapidKey(), contact }, sealed),
    ).rejects.toThrow();
  });
});

describe("assertWebPushConfig", () => {
  it("fails at startup for a key or a contact that cannot work", async () => {
    const privateKey = await createVapidKey();
    const { d: _d, ...publicOnly } = privateKey;
    expect(() => assertWebPushConfig({ privateKey, contact })).not.toThrow();
    expect(() =>
      assertWebPushConfig({ privateKey, contact: "https://owner.example/" }),
    ).not.toThrow();
    for (const bad of [
      publicOnly,
      { ...privateKey, crv: "P-384" },
      { ...privateKey, d: "short" },
      {} as JsonWebKey,
      undefined as unknown as JsonWebKey,
    ]) {
      expect(() => assertWebPushConfig({ privateKey: bad, contact })).toThrow(
        /webPush\.privateKey/,
      );
    }
    for (const bad of ["owner@owner.example", "", "http://owner.example"]) {
      expect(() => assertWebPushConfig({ privateKey, contact: bad })).toThrow(
        /webPush\.contact/,
      );
    }
  });
});
