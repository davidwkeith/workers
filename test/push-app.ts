/**
 * The app's side of Web Push, for tests: the keys of one subscription, and the
 * decryption of what the site sends to it. Written from the specifications and
 * not from `@dwk/mastodon-api`, so that a mistake there does not hide here.
 *
 * - `aesgcm`: as Ice Cubes and Mastodon for iOS read it
 *   (`NotificationServiceSupport.swift`).
 * - `aes128gcm`: RFC 8291 and RFC 8188.
 */

/** The parts of the runtime's Web Crypto that this file uses. */
type Derive = Parameters<SubtleCrypto["deriveBits"]>[0];

const encoder = new TextEncoder();

export function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export function fromBase64Url(value: string): Uint8Array {
  const binary = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

const join = (...parts: readonly Uint8Array[]): Uint8Array =>
  Uint8Array.from(parts.flatMap((part) => [...part]));

async function hkdf(
  input: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  bytes: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", input, "HKDF", false, [
    "deriveBits",
  ]);
  const algorithm = { name: "HKDF", hash: "SHA-256", salt, info };
  return new Uint8Array(
    await crypto.subtle.deriveBits(algorithm as Derive, key, bytes * 8),
  );
}

export interface PushApp {
  /** `subscription[keys]`, as the app sends them. */
  readonly keys: { readonly p256dh: string; readonly auth: string };
  /** The text of a message. Throws when it is not for this app. */
  decrypt(headers: Headers, body: Uint8Array): Promise<string>;
}

export async function createPushApp(): Promise<PushApp> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const own = new Uint8Array(
    (await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer,
  );
  const auth = crypto.getRandomValues(new Uint8Array(16));

  const agree = async (server: Uint8Array): Promise<Uint8Array> => {
    const algorithm = {
      name: "ECDH",
      public: await crypto.subtle.importKey(
        "raw",
        server,
        { name: "ECDH", namedCurve: "P-256" },
        false,
        [],
      ),
    };
    return new Uint8Array(
      await crypto.subtle.deriveBits(
        algorithm as unknown as Derive,
        pair.privateKey,
        256,
      ),
    );
  };
  const open = async (
    key: Uint8Array,
    iv: Uint8Array,
    sealed: Uint8Array,
  ): Promise<Uint8Array> =>
    new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv },
        await crypto.subtle.importKey("raw", key, "AES-GCM", false, [
          "decrypt",
        ]),
        sealed,
      ),
    );

  return {
    keys: { p256dh: base64Url(own), auth: base64Url(auth) },

    async decrypt(headers, body) {
      if (headers.get("content-encoding") === "aes128gcm") {
        const salt = body.slice(0, 16);
        const keyEnd = 21 + (body[20] ?? 0);
        const server = body.slice(21, keyEnd);
        const input = await hkdf(
          await agree(server),
          auth,
          join(encoder.encode("WebPush: info\0"), own, server),
          32,
        );
        const plain = await open(
          await hkdf(
            input,
            salt,
            encoder.encode("Content-Encoding: aes128gcm\0"),
            16,
          ),
          await hkdf(
            input,
            salt,
            encoder.encode("Content-Encoding: nonce\0"),
            12,
          ),
          body.slice(keyEnd),
        );
        // The last byte that is not padding ends the record.
        let end = plain.length - 1;
        while (plain[end] === 0) end -= 1;
        if (plain[end] !== 2) throw new Error("not the last record");
        return new TextDecoder().decode(plain.slice(0, end));
      }

      const parameter = (header: string, name: string): Uint8Array => {
        const part = (headers.get(header) ?? "")
          .split(";")
          .find((item) => item.startsWith(`${name}=`));
        if (!part) throw new Error(`no ${name} in ${header}`);
        return fromBase64Url(part.slice(name.length + 1));
      };
      const server = parameter("crypto-key", "dh");
      const salt = parameter("encryption", "salt");
      const input = await hkdf(
        await agree(server),
        auth,
        encoder.encode("Content-Encoding: auth\0"),
        32,
      );
      const info = (type: string): Uint8Array =>
        join(
          encoder.encode(`Content-Encoding: ${type}\0P-256\0`),
          new Uint8Array([0, 65]),
          own,
          new Uint8Array([0, 65]),
          server,
        );
      const plain = await open(
        await hkdf(input, salt, info("aesgcm"), 16),
        await hkdf(input, salt, info("nonce"), 12),
        body,
      );
      const padding = (plain[0] ?? 0) * 256 + (plain[1] ?? 0);
      return new TextDecoder().decode(plain.slice(2 + padding));
    },
  };
}

/** A new VAPID key, as a deployment has it in a secret. */
export async function createVapidKey(): Promise<JsonWebKey> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  return (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
}

/** One request that a push service got. */
export interface PushedRequest {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Uint8Array;
}

/** A push service that keeps what it gets, and answers with `status`. */
export function createPushService(status: number | (() => number) = 201): {
  readonly requests: PushedRequest[];
  readonly fetch: typeof fetch;
} {
  const requests: PushedRequest[] = [];
  return {
    requests,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as string, init as RequestInit);
      requests.push({
        url: request.url,
        headers: request.headers,
        body: new Uint8Array(await request.arrayBuffer()),
      });
      return new Response(null, {
        status: typeof status === "number" ? status : status(),
      });
    }) as typeof fetch,
  };
}
