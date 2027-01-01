/**
 * The owner check: Cloudflare Access guards {@link LOGIN_PATH} (approval.ts)
 * and puts a signed JWT on each request that it lets through. This module
 * verifies that JWT, because a header alone proves nothing: a request that
 * reaches the Worker by another hostname has not passed Access.
 *
 * The rest of the target has no Access application in front of it. The hosted
 * suites and other servers must reach it without a sign-in.
 *
 * @see https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/
 */

export interface AccessEnv {
  /** Zero Trust team domain, e.g. `example.cloudflareaccess.com`. */
  readonly ACCESS_TEAM_DOMAIN?: string;
  /** Application Audience (AUD) tag of the Access application on the login path. */
  readonly ACCESS_AUD?: string;
  /** The one email address that Access must vouch for. */
  readonly OWNER_EMAIL?: string;
}

interface AccessKey {
  readonly kid: string;
  readonly kty: string;
  readonly n: string;
  readonly e: string;
}

/** Access rotates its keys every few weeks, and serves the new one beforehand. */
const KEYS_MAX_AGE_MS = 3_600_000;
/**
 * Shortest time between two fetches, failed ones included, so that made-up
 * requests cannot cause one each.
 */
const KEYS_MIN_AGE_MS = 60_000;

/** The keys of the last fetch, and when it ended. A failed one has no keys. */
let cached:
  | { readonly team: string; readonly at: number; readonly keys: AccessKey[] }
  | undefined;

async function accessKey(
  team: string,
  kid: unknown,
): Promise<AccessKey | undefined> {
  const find = () => cached?.keys.find((key) => key.kid === kid);
  const age = cached?.team === team ? Date.now() - cached.at : Infinity;
  if (age > KEYS_MAX_AGE_MS || (age > KEYS_MIN_AGE_MS && !find())) {
    const keys = await fetchKeys(team);
    cached = { team, at: Date.now(), keys };
  }
  return find();
}

/**
 * The team's public keys, or none when they cannot be read. That refuses the
 * owner too, so it is logged: the page alone would say "not the owner".
 */
async function fetchKeys(team: string): Promise<AccessKey[]> {
  // The deployment's own configured host, never one that the token names.
  const url = `https://${team}/cdn-cgi/access/certs`;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json<{ keys: AccessKey[] }>()).keys;
  } catch (error) {
    console.error(
      "@dwk/conformance-target: cannot read the Access keys",
      { host: team },
      error,
    );
    return [];
  }
}

function fromBase64url(text: string): Uint8Array {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function parsePart(part: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(fromBase64url(part))) as Record<
    string,
    unknown
  >;
}

/**
 * Whether Cloudflare Access vouches for the owner on this request. `false`
 * when a setting is missing, so an incomplete deployment lets nobody in.
 */
export async function isOwner(
  request: Request,
  env: AccessEnv,
): Promise<boolean> {
  const { ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud, OWNER_EMAIL: owner } = env;
  if (!team || !aud || !owner) return false;
  const [header, payload, signature, ...rest] =
    request.headers.get("cf-access-jwt-assertion")?.split(".") ?? [];
  if (!header || !payload || !signature || rest.length > 0) return false;
  try {
    // The claims first: a token for something else needs no key.
    const claims = parsePart(payload);
    const now = Date.now() / 1000;
    if (
      claims.iss !== `https://${team}` ||
      ![claims.aud].flat().includes(aud) ||
      typeof claims.exp !== "number" ||
      claims.exp <= now ||
      (typeof claims.nbf === "number" && claims.nbf > now) ||
      typeof claims.email !== "string" ||
      claims.email.toLowerCase() !== owner.toLowerCase()
    ) {
      return false;
    }

    const { alg, kid } = parsePart(header);
    if (alg !== "RS256") return false;
    const jwk = await accessKey(team, kid);
    if (!jwk) return false;
    const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e },
      algorithm,
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      algorithm,
      key,
      fromBase64url(signature),
      new TextEncoder().encode(`${header}.${payload}`),
    );
  } catch {
    // Not a JWT, or not a usable key.
    return false;
  }
}
