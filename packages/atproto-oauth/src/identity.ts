/**
 * AT Protocol identity: handle → DID → DID document → handle and PDS.
 *
 * A handle counts only when both directions agree: it resolves to the DID, and
 * the DID's document claims it. Otherwise anybody could point a domain at
 * another person's account.
 *
 * @see https://atproto.com/specs/handle
 * @see https://atproto.com/specs/did
 */

import type { ResolvedConfig } from "./config.js";
import { SignInError } from "./errors.js";
import { fetchText, isObject, parseJsonObject } from "./http.js";

/** A resolved account. */
export interface Identity {
  readonly did: string;
  /** The verified handle, or `null` when the account has none that verifies. */
  readonly handle: string | null;
  /** Origin of the account's Personal Data Server. */
  readonly pds: string;
}

// The reference expression of the handle specification.
const HANDLE =
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** TLDs that the handle specification disallows, and `.test`, for development only. */
const DISALLOWED_TLDS = new Set([
  "alt",
  "arpa",
  "example",
  "internal",
  "invalid",
  "local",
  "localhost",
  "onion",
  "test",
]);
const DID_PLC = /^did:plc:[a-z2-7]{24}$/;
const DID_WEB_PREFIX = "did:web:";
const DNS_TXT = 16;
const DNS_NAME_MAX = 253;

/** Whether a lowercase name can be a handle, and thus a `did:web` host. */
export function isHandle(value: string): boolean {
  return (
    value.length <= DNS_NAME_MAX &&
    HANDLE.test(value) &&
    !DISALLOWED_TLDS.has(value.slice(value.lastIndexOf(".") + 1))
  );
}

/**
 * Whether `value` is a DID of a method that AT Protocol accepts: `did:plc`, or
 * `did:web` with a hostname only (no path, no port).
 */
export function isDid(value: string): boolean {
  return (
    DID_PLC.test(value) ||
    (value.startsWith(DID_WEB_PREFIX) &&
      isHandle(value.slice(DID_WEB_PREFIX.length)))
  );
}

/**
 * Turn what a visitor typed into a handle or a DID; `null` when it is neither.
 * Accepts a leading `@`, upper case, and the invisible direction marks that come
 * along when a handle is copied from an app.
 */
export function normalizeIdentifier(input: string): string | null {
  const value = input
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .trim()
    .replace(/^@/, "");
  if (isDid(value)) return value;
  const handle = value.toLowerCase();
  return isHandle(handle) ? handle : null;
}

/** Resolve an identifier from {@link normalizeIdentifier} to an account. */
export async function resolveIdentity(
  config: ResolvedConfig,
  identifier: string,
): Promise<Identity> {
  if (isDid(identifier)) {
    const document = await fetchDidDocument(config, identifier);
    const claimed = claimedHandle(document);
    const verified =
      claimed !== null && (await resolveHandle(config, claimed)) === identifier;
    return {
      did: identifier,
      handle: verified ? claimed : null,
      pds: pdsOrigin(document, identifier),
    };
  }

  const did = await resolveHandle(config, identifier);
  if (did === null) {
    throw new SignInError("handle_not_found", "handle_unresolved");
  }
  const document = await fetchDidDocument(config, did);
  if (claimedHandle(document) !== identifier) {
    throw new SignInError("handle_not_found", "handle_not_claimed");
  }
  return { did, handle: identifier, pds: pdsOrigin(document, did) };
}

/** Handle → DID. DNS has precedence; HTTPS answers when DNS has no record. */
async function resolveHandle(
  config: ResolvedConfig,
  handle: string,
): Promise<string | null> {
  const dns = await resolveHandleDns(config, handle);
  if (dns === "ambiguous") return null;
  return dns ?? (await resolveHandleHttps(config, handle));
}

async function resolveHandleDns(
  config: ResolvedConfig,
  handle: string,
): Promise<string | "ambiguous" | null> {
  const name = `_atproto.${handle}`;
  if (name.length > DNS_NAME_MAX) return null;
  const url = new URL(config.dohUrl);
  url.searchParams.set("name", name);
  url.searchParams.set("type", "TXT");
  let body: Record<string, unknown> | null;
  try {
    const response = await fetchText(config, url.href, {
      headers: { accept: "application/dns-json" },
    });
    body = response.status === 200 ? parseJsonObject(response.text) : null;
  } catch {
    return null;
  }
  const answers = Array.isArray(body?.Answer) ? body.Answer : [];
  const dids = new Set<string>();
  for (const answer of answers) {
    if (!isObject(answer) || answer.type !== DNS_TXT) continue;
    if (typeof answer.data !== "string") continue;
    const text = txtValue(answer.data);
    if (!text.startsWith("did=")) continue;
    const did = text.slice("did=".length);
    if (isDid(did)) dids.add(did);
  }
  if (dids.size > 1) return "ambiguous";
  return [...dids][0] ?? null;
}

/** Join the quoted character-strings of a TXT record in presentation format. */
function txtValue(data: string): string {
  const parts = data.match(/"(?:[^"\\]|\\.)*"/g);
  return parts ? parts.map((part) => part.slice(1, -1)).join("") : data;
}

async function resolveHandleHttps(
  config: ResolvedConfig,
  handle: string,
): Promise<string | null> {
  try {
    const response = await fetchText(
      config,
      `https://${handle}/.well-known/atproto-did`,
      { headers: { accept: "text/plain" } },
      { maxRedirects: 3, hostIsVisitor: true },
    );
    const did = response.text.trim();
    return response.status >= 200 && response.status < 300 && isDid(did)
      ? did
      : null;
  } catch {
    return null;
  }
}

async function fetchDidDocument(
  config: ResolvedConfig,
  did: string,
): Promise<Record<string, unknown>> {
  const url = did.startsWith(DID_WEB_PREFIX)
    ? `https://${did.slice(DID_WEB_PREFIX.length)}/.well-known/did.json`
    : `${config.plcDirectoryUrl}/${did}`;
  let document: Record<string, unknown> | null = null;
  let cause: unknown;
  try {
    const response = await fetchText(
      config,
      url,
      { headers: { accept: "application/did+ld+json, application/json" } },
      { hostIsVisitor: did.startsWith(DID_WEB_PREFIX) },
    );
    if (response.status === 200) document = parseJsonObject(response.text);
  } catch (error) {
    cause = error;
  }
  if (document === null) {
    throw new SignInError("handle_not_found", "did_unresolved", { cause });
  }
  if (document.id !== did) {
    throw new SignInError("handle_not_found", "did_document_mismatch");
  }
  return document;
}

/** The first syntactically valid handle in `alsoKnownAs`; later ones don't count. */
function claimedHandle(document: Record<string, unknown>): string | null {
  const names = Array.isArray(document.alsoKnownAs) ? document.alsoKnownAs : [];
  for (const name of names) {
    if (typeof name !== "string" || !name.startsWith("at://")) continue;
    const handle = name.slice("at://".length).toLowerCase();
    if (HANDLE.test(handle)) return isHandle(handle) ? handle : null;
  }
  return null;
}

function pdsOrigin(document: Record<string, unknown>, did: string): string {
  const services = Array.isArray(document.service) ? document.service : [];
  const service = services.find(
    (entry): entry is Record<string, unknown> =>
      isObject(entry) &&
      (entry.id === "#atproto_pds" || entry.id === `${did}#atproto_pds`) &&
      entry.type === "AtprotoPersonalDataServer",
  );
  if (typeof service?.serviceEndpoint === "string") {
    try {
      const url = new URL(service.serviceEndpoint);
      // Bare origin only. A trailing slash is common and harmless.
      if (url.protocol === "https:" && url.href === `${url.origin}/`) {
        return url.origin;
      }
    } catch {
      // Falls through to the error below.
    }
  }
  throw new SignInError("server_error", "pds_missing");
}
