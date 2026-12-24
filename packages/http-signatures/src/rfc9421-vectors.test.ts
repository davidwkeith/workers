import { describe, expect, it } from "vitest";

import { verifyMessage, type HttpMessage } from "./index.js";

/**
 * The request examples of RFC 9421, Appendix B.2, over the `test-request`
 * message with the keys of Appendix B.1.
 *
 * B.2.2 covers `@query-param` with a `name` parameter. This library does not
 * support component parameters, so it must refuse the signature. Not here:
 * B.2.4 signs a response, and B.2.5 uses HMAC, which the algorithm allow-list
 * leaves out.
 */
const BODY = '{"hello": "world"}';
const REQUEST: HttpMessage = {
  method: "POST",
  url: "https://example.com/foo?param=Value&Pet=dog",
  headers: {
    host: "example.com",
    date: "Tue, 20 Apr 2021 02:07:55 GMT",
    "content-type": "application/json",
    "content-digest":
      "sha-512=:WZDPaVn/7XgHaAy8pmojAkGWoRx2UFChF41A2svX+TaPm+AbwAgBWnrIiYllu7BNNyealdVLvRwEmTHWXvJwew==:",
    "content-length": "18",
  },
};
const CREATED = 1618884473;

const KEYS: Record<string, { jwk: JsonWebKey; algorithm: object }> = {
  "test-key-rsa-pss": {
    jwk: {
      kty: "RSA",
      n: "r4tmm3r20Wd_PbqvP1s2-QEtvpuRaV8Yq40gjUR8y2Rjxa6dpG2GXHbPfvMs8ct-Lh1GH45x28Rw3Ry53mm-oAXjyQ86OnDkZ5N8lYbggD4O3w6M6pAvLkhk95AndTrifbIFPNU8PPMO7OyrFAHqgDsznjPFmTOtCEcN2Z1FpWgchwuYLPL-Wokqltd11nqqzi-bJ9cvSKADYdUAAN5WUtzdpiy6LbTgSxP7ociU4Tn0g5I6aDZJ7A8Lzo0KSyZYoA485mqcO0GVAdVw9lq4aOT9v6d-nb4bnNkQVklLQ3fVAvJm-xdDOp9LCNCN48V2pnDOkFV6-U9nV5oyc6XI2w",
      e: "AQAB",
    },
    algorithm: { name: "RSA-PSS", hash: "SHA-512" },
  },
  "test-key-ed25519": {
    jwk: {
      kty: "OKP",
      crv: "Ed25519",
      x: "JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs",
    },
    algorithm: { name: "Ed25519" },
  },
};

const VECTORS = [
  {
    section: "B.2.1",
    title: "minimal signature using rsa-pss-sha512",
    signatureInput:
      'sig-b21=();created=1618884473;keyid="test-key-rsa-pss";nonce="b3k2pp5k7z-50gnwp.yemd"',
    signature:
      "sig-b21=:d2pmTvmbncD3xQm8E9ZV2828BjQWGgiwAaw5bAkgibUopemLJcWDy/lkbbHAve4cRAtx31Iq786U7it++wgGxbtRxf8Udx7zFZsckzXaJMkA7ChG52eSkFxykJeNqsrWH5S+oxNFlD4dzVuwe8DhTSja8xxbR/Z2cOGdCbzR72rgFWhzx2VjBqJzsPLMIQKhO4DGezXehhWwE56YCE+O6c0mKZsfxVrogUvA4HELjVKWmAvtl6UnCh8jYzuVG5WSb/QEVPnP5TmcAnLH1g+s++v6d4s8m0gCw1fV5/SITLq9mhho8K3+7EPYTU8IU1bLhdxO5Nyt8C8ssinQ98Xw9Q==:",
    reason: null,
  },
  {
    section: "B.2.2",
    title: "selective covered components using rsa-pss-sha512",
    signatureInput:
      'sig-b22=("@authority" "content-digest" "@query-param";name="Pet");created=1618884473;keyid="test-key-rsa-pss";tag="header-example"',
    signature:
      "sig-b22=:LjbtqUbfmvjj5C5kr1Ugj4PmLYvx9wVjZvD9GsTT4F7GrcQEdJzgI9qHxICagShLRiLMlAJjtq6N4CDfKtjvuJyE5qH7KT8UCMkSowOB4+ECxCmT8rtAmj/0PIXxi0A0nxKyB09RNrCQibbUjsLS/2YyFYXEu4TRJQzRw1rLEuEfY17SARYhpTlaqwZVtR8NV7+4UKkjqpcAoFqWFQh62s7Cl+H2fjBSpqfZUJcsIk4N6wiKYd4je2U/lankenQ99PZfB4jY3I5rSV2DSBVkSFsURIjYErOs0tFTQosMTAoxk//0RoKUqiYY8Bh0aaUEb0rQl3/XaVe4bXTugEjHSw==:",
    reason: "components_malformed",
  },
  {
    section: "B.2.3",
    title: "full coverage using rsa-pss-sha512",
    signatureInput:
      'sig-b23=("date" "@method" "@path" "@query" "@authority" "content-type" "content-digest" "content-length");created=1618884473;keyid="test-key-rsa-pss"',
    signature:
      "sig-b23=:bbN8oArOxYoyylQQUU6QYwrTuaxLwjAC9fbY2F6SVWvh0yBiMIRGOnMYwZ/5MR6fb0Kh1rIRASVxFkeGt683+qRpRRU5p2voTp768ZrCUb38K0fUxN0O0iC59DzYx8DFll5GmydPxSmme9v6ULbMFkl+V5B1TP/yPViV7KsLNmvKiLJH1pFkh/aYA2HXXZzNBXmIkoQoLd7YfW91kE9o/CCoC1xMy7JA1ipwvKvfrs65ldmlu9bpG6A9BmzhuzF8Eim5f8ui9eH8LZH896+QIF61ka39VBrohr9iyMUJpvRX2Zbhl5ZJzSRxpJyoEZAFL2FUo5fTIztsDZKEgM4cUA==:",
    reason: null,
  },
  {
    section: "B.2.6",
    title: "signing a request using ed25519",
    signatureInput:
      'sig-b26=("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
    signature:
      "sig-b26=:wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==:",
    reason: null,
  },
];

function verify(
  vector: (typeof VECTORS)[number],
  request: HttpMessage = REQUEST,
) {
  return verifyMessage(
    {
      ...request,
      headers: {
        ...request.headers,
        "signature-input": vector.signatureInput,
        signature: vector.signature,
      },
    },
    {
      now: CREATED,
      body: BODY,
      resolveKey: ({ keyId }) => {
        const key = keyId === null ? undefined : KEYS[keyId];
        if (key === undefined) return null;
        return crypto.subtle.importKey(
          "jwk",
          key.jwk,
          key.algorithm as { name: string },
          true,
          ["verify"],
        );
      },
    },
  );
}

describe("RFC 9421 Appendix B.2 examples", () => {
  for (const vector of VECTORS) {
    const { section, title, reason } = vector;
    if (reason === null) {
      it(`verifies ${section}, ${title}`, async () => {
        const result = await verify(vector);
        expect(result.reason).toBeUndefined();
        expect(result.valid).toBe(true);
      });
    } else {
      it(`refuses ${section}, ${title}`, async () => {
        expect(await verify(vector)).toMatchObject({ valid: false, reason });
      });
    }
  }

  it("refuses B.2.3 when a covered header changes", async () => {
    const vector = VECTORS.find(({ section }) => section === "B.2.3")!;
    const changed = {
      ...REQUEST,
      headers: { ...REQUEST.headers, "content-type": "text/plain" },
    };
    expect(await verify(vector, changed)).toMatchObject({
      valid: false,
      reason: "signature_invalid",
    });
  });
});
