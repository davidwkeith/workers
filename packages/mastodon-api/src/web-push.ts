/**
 * The Web Push protocol on Web Crypto: the encryption of a message for one
 * browser or app, and the VAPID signature that says which server sent it.
 *
 * Both encodings are here. `aes128gcm` is the standard (RFC 8291). `aesgcm` is
 * the draft before it, which Mastodon sends unless the app asks for the
 * standard one, and which is the only one that Ice Cubes reads.
 *
 * @see https://www.rfc-editor.org/rfc/rfc8291
 * @see https://datatracker.ietf.org/doc/html/draft-ietf-webpush-encryption-04
 * @see https://www.rfc-editor.org/rfc/rfc8292
 */

import { base64Bytes, base64Url } from "./encoding.js";

/** What the deployment needs to send Web Push. */
export interface WebPushConfig {
  /**
   * The VAPID key: a P-256 **private** JWK (`kty: "EC"`, `crv: "P-256"`, with
   * `x`, `y` and `d`; a secret binding's value, parsed). Apps get the public
   * half. A new key ends every subscription that was made with the old one.
   */
  readonly privateKey: JsonWebKey;
  /**
   * How the operator of a push service can reach the site: a `mailto:` or
   * `https:` address. Each push service that an app chooses can read it.
   */
  readonly contact: string;
}

/** The keys of one subscription, as the app sent them. */
export interface PushKeys {
  /** The app's P-256 public key, uncompressed, in base64 or base64url. */
  readonly p256dh: string;
  /** 16 random bytes, in base64 or base64url. */
  readonly auth: string;
}

/** How long a VAPID signature is valid. RFC 8292 allows 24 hours at most. */
const VAPID_LIFETIME_SECONDS = 12 * 60 * 60;

/** The record size in an `aes128gcm` header. A message is one record. */
const RECORD_SIZE = 4096;

const encoder = new TextEncoder();

type DeriveAlgorithm = Parameters<SubtleCrypto["deriveBits"]>[0];

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(
    parts.reduce((sum, { length }) => sum + length, 0),
  );
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function hkdf(
  input: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", input, "HKDF", false, [
    "deriveBits",
  ]);
  const algorithm = { name: "HKDF", hash: "SHA-256", salt, info };
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      algorithm as DeriveAlgorithm,
      key,
      length * 8,
    ),
  );
}

/**
 * Check the config when the site starts. Throws for a key that is not a private
 * P-256 JWK, and for a contact that push services refuse.
 */
export function assertWebPushConfig(config: WebPushConfig): void {
  const { kty, crv, x, y, d } = config.privateKey ?? {};
  if (
    kty !== "EC" ||
    crv !== "P-256" ||
    [x, y, d].some(
      (part) => typeof part !== "string" || base64Bytes(part)?.length !== 32,
    )
  ) {
    throw new Error(
      "@dwk/mastodon-api: `webPush.privateKey` must be a private P-256 JWK with `x`, `y` and `d`",
    );
  }
  if (!/^(?:mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(config.contact)) {
    throw new Error(
      "@dwk/mastodon-api: `webPush.contact` must be a `mailto:` or `https:` address",
    );
  }
}

/** The public VAPID key as apps get it: the uncompressed point, in base64url. */
export function vapidPublicKey({ privateKey }: WebPushConfig): string {
  return base64Url(
    concat(
      new Uint8Array([4]),
      base64Bytes(privateKey.x ?? "") ?? new Uint8Array(),
      base64Bytes(privateKey.y ?? "") ?? new Uint8Array(),
    ),
  );
}

/** The app's public key, or `null` when the keys are not usable. */
export async function importPushKeys(
  keys: PushKeys,
): Promise<{ key: CryptoKey; point: Uint8Array; auth: Uint8Array } | null> {
  const point = base64Bytes(keys.p256dh);
  const auth = base64Bytes(keys.auth);
  if (point?.length !== 65 || auth?.length !== 16) return null;
  try {
    const algorithm = { name: "ECDH", namedCurve: "P-256" };
    // Refuses a point that is not on the curve.
    const key = await crypto.subtle.importKey(
      "raw",
      point,
      algorithm,
      false,
      [],
    );
    return { key, point, auth };
  } catch {
    return null;
  }
}

/** The random parts of one message. Only a test gives its own. */
export interface PushRandomness {
  readonly salt: Uint8Array;
  readonly keyPair: CryptoKeyPair;
}

async function freshRandomness(): Promise<PushRandomness> {
  return {
    salt: crypto.getRandomValues(new Uint8Array(16)),
    keyPair: (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair,
  };
}

/** An encrypted message, and the headers that its encoding needs. */
export interface EncryptedPush {
  readonly body: Uint8Array;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * Encrypt one message so that only the app can read it. Throws when the keys
 * are not usable.
 */
export async function encryptPush(
  message: string,
  keys: PushKeys,
  standard: boolean,
  randomness?: PushRandomness,
): Promise<EncryptedPush> {
  const app = await importPushKeys(keys);
  if (!app) throw new Error("@dwk/mastodon-api: unusable push keys");
  const { salt, keyPair } = randomness ?? (await freshRandomness());
  const own = new Uint8Array(
    (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer,
  );
  const agreement = { name: "ECDH", public: app.key };
  const secret = new Uint8Array(
    await crypto.subtle.deriveBits(
      agreement as unknown as DeriveAlgorithm,
      keyPair.privateKey,
      256,
    ),
  );

  const text = encoder.encode(message);
  const label = (value: string): Uint8Array => encoder.encode(`${value}\0`);
  const seal = async (
    input: Uint8Array,
    encoding: string,
    context: Uint8Array,
    padded: Uint8Array,
  ): Promise<Uint8Array> => {
    const contentKey = await crypto.subtle.importKey(
      "raw",
      await hkdf(
        input,
        salt,
        concat(label(`Content-Encoding: ${encoding}`), context),
        16,
      ),
      "AES-GCM",
      false,
      ["encrypt"],
    );
    const iv = await hkdf(
      input,
      salt,
      concat(label("Content-Encoding: nonce"), context),
      12,
    );
    return new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv }, contentKey, padded),
    );
  };

  if (standard) {
    const input = await hkdf(
      secret,
      app.auth,
      concat(label("WebPush: info"), app.point, own),
      32,
    );
    // The byte 2 ends the last record; there is no padding after it.
    const sealed = await seal(
      input,
      "aes128gcm",
      new Uint8Array(),
      concat(text, new Uint8Array([2])),
    );
    const header = new Uint8Array(21);
    header.set(salt);
    new DataView(header.buffer).setUint32(16, RECORD_SIZE);
    header[20] = own.length;
    return {
      body: concat(header, own, sealed),
      headers: { "content-encoding": "aes128gcm" },
    };
  }

  const input = await hkdf(
    secret,
    app.auth,
    label("Content-Encoding: auth"),
    32,
  );
  const length = new Uint8Array([0, 65]);
  const context = concat(label("P-256"), length, app.point, length, own);
  // The first two bytes are the length of the padding: none.
  const body = await seal(
    input,
    "aesgcm",
    context,
    concat(new Uint8Array(2), text),
  );
  return {
    body,
    headers: {
      "content-encoding": "aesgcm",
      encryption: `salt=${base64Url(salt)}`,
      "crypto-key": `dh=${base64Url(own)}`,
    },
  };
}

/**
 * The headers that prove which server sends the message (RFC 8292). The
 * signature names the push service, so it is of no use at another one.
 */
export async function vapidHeaders(
  config: WebPushConfig,
  endpoint: string,
  standard: boolean,
  now: number = Date.now(),
): Promise<Readonly<Record<string, string>>> {
  const { kty, crv, x, y, d } = config.privateKey;
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty, crv, x, y, d } as JsonWebKey,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const part = (value: unknown): string =>
    base64Url(encoder.encode(JSON.stringify(value)));
  const signed = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + VAPID_LIFETIME_SECONDS,
    sub: config.contact,
  })}`;
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    encoder.encode(signed),
  );
  const token = `${signed}.${base64Url(new Uint8Array(signature))}`;
  const publicKey = vapidPublicKey(config);
  return standard
    ? { authorization: `vapid t=${token},k=${publicKey}` }
    : {
        authorization: `WebPush ${token}`,
        "crypto-key": `p256ecdsa=${publicKey}`,
      };
}

/** The key that seals the access tokens of the subscriptions. */
async function sealingKey({ privateKey }: WebPushConfig): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    await hkdf(
      base64Bytes(privateKey.d ?? "") ?? new Uint8Array(),
      new Uint8Array(),
      encoder.encode("@dwk/mastodon-api push access token"),
      32,
    ),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Seal an access token for the database. The message to an app must hold the
 * token (see `push-send.ts`), but the database must not: with the key outside
 * it, a copy of the database is of no use to sign in.
 */
export async function sealToken(
  config: WebPushConfig,
  token: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await sealingKey(config),
    encoder.encode(token),
  );
  return base64Url(concat(iv, new Uint8Array(sealed)));
}

/** Open what {@link sealToken} sealed. Throws for another key. */
export async function openToken(
  config: WebPushConfig,
  sealed: string,
): Promise<string> {
  const bytes = base64Bytes(sealed) ?? new Uint8Array();
  return new TextDecoder().decode(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, 12) },
      await sealingKey(config),
      bytes.slice(12),
    ),
  );
}
