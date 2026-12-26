/**
 * Encryption of what is stored: tokens and private keys. Someone who reads the
 * database, or a backup of it, must not be able to write to the owner's account.
 */

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
}

/** Seals and opens JSON values with a key derived from one secret. */
export interface Sealer {
  /** `context` names the place of the value; {@link open} needs the same one. */
  seal(value: unknown, context: string): Promise<string>;
  /** `null` when the secret has changed, or the value is not from this place. */
  open<T>(sealed: string, context: string): Promise<T | null>;
}

export function createSealer(secret: string): Sealer {
  // Domain-separated, so that the composer can pass a secret it uses elsewhere.
  let key: Promise<CryptoKey> | undefined;
  const getKey = (): Promise<CryptoKey> =>
    (key ??= (async () =>
      crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: new Uint8Array(),
          info: encoder.encode("@dwk/standard-site seal v1"),
        },
        await crypto.subtle.importKey(
          "raw",
          encoder.encode(secret),
          "HKDF",
          false,
          ["deriveKey"],
        ),
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      ))());

  return {
    async seal(value, context) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
        await getKey(),
        encoder.encode(JSON.stringify(value)),
      );
      return `${toBase64(iv)}.${toBase64(new Uint8Array(data))}`;
    },

    async open<T>(sealed: string, context: string): Promise<T | null> {
      const [iv = "", data = ""] = sealed.split(".");
      try {
        const plain = await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: fromBase64(iv),
            additionalData: encoder.encode(context),
          },
          await getKey(),
          fromBase64(data),
        );
        return JSON.parse(new TextDecoder().decode(plain)) as T;
      } catch {
        return null;
      }
    },
  };
}
