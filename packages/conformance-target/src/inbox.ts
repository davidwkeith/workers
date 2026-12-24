/**
 * A public Linked Data Notifications inbox, for the receiver tests of the LDN
 * suite (https://github.com/csarven/ldn-tests). The suite cannot sign in, so it
 * needs an inbox that everybody can append to and read.
 *
 * It is a pod of its own (`/ldn`), so no other data is near it. The access rule
 * is a real `.acl` document, which the first request writes. Because the inbox
 * is open to the internet, this mount also:
 *
 * - takes only RDF, so nobody can host a web page or a file here;
 * - limits the size of a notification and the number of them;
 * - never passes on a method, `Link` or credentials that the suite does not need;
 * - is emptied every day (`emptyInbox`).
 */

import { createSolidPod, type SolidPodConfig } from "@dwk/solid-pod";

import type { ConformanceEnv } from "./config.js";
import { ownerWebId } from "./config.js";

/** Path of the inbox. */
export const INBOX_PATH = "/ldn/inbox/";

const MAX_BYTES = 64 * 1024;
const MAX_NOTIFICATIONS = 100;
const RDF_TYPES: ReadonlySet<string> = new Set([
  "application/ld+json",
  "text/turtle",
]);
const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
const FORWARDED_HEADERS = [
  "accept",
  "content-type",
  "if-none-match",
  "origin",
  "slug",
] as const;
const LDP_CONTAINS = "http://www.w3.org/ns/ldp#contains";

type Handler = (
  request: Request,
  env: ConformanceEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

/** The pod as its owner sees it. Only this module calls it. */
function ownerPod(env: ConformanceEnv): Handler {
  const config: SolidPodConfig = {
    baseUrl: `${env.BASE_URL}/ldn`,
    owner: ownerWebId(env),
    authenticate: () => ({
      webid: ownerWebId(env),
      jti: crypto.randomUUID(),
      jkt: "conformance-inbox",
    }),
  };
  return createSolidPod(config);
}

/** The pod as everybody else sees it: no credentials count. */
function publicPod(env: ConformanceEnv): Handler {
  return createSolidPod({
    baseUrl: `${env.BASE_URL}/ldn`,
    owner: ownerWebId(env),
    authenticate: () => null,
    allowAnonymousWrites: true,
  });
}

/** Make the inbox and its access rule, unless they are there. */
async function ensureInbox(
  env: ConformanceEnv,
  ctx: ExecutionContext,
): Promise<void> {
  const pod = ownerPod(env);
  const inbox = `${env.BASE_URL}${INBOX_PATH}`;
  const acl = `${inbox}.acl`;
  const existing = await pod(new Request(acl), env, ctx);
  await existing.body?.cancel();
  if (existing.ok) return;
  const put = async (url: string, body: string): Promise<void> => {
    const response = await pod(
      new Request(url, {
        method: "PUT",
        headers: { "content-type": "text/turtle" },
        body,
      }),
      env,
      ctx,
    );
    if (!response.ok) {
      throw new Error(`LDN inbox: PUT ${url} gave ${response.status}`);
    }
  };
  await put(
    inbox,
    `@prefix dcterms: <http://purl.org/dc/terms/> .
<> dcterms:title "Public test inbox. It is emptied every day." .`,
  );
  // Everybody can add a notification and read them all, but not change one: the
  // rule for the members (`acl:default`) has only Read.
  await put(
    acl,
    `@prefix acl: <http://www.w3.org/ns/auth/acl#> .
@prefix foaf: <http://xmlns.com/foaf/0.1/> .
<#inbox> a acl:Authorization ; acl:accessTo <${inbox}> ;
  acl:agentClass foaf:Agent ; acl:mode acl:Read, acl:Append .
<#notifications> a acl:Authorization ; acl:default <${inbox}> ;
  acl:agentClass foaf:Agent ; acl:mode acl:Read .`,
  );
}

/** The URLs of the notifications in the inbox. */
async function listNotifications(
  env: ConformanceEnv,
  ctx: ExecutionContext,
): Promise<string[]> {
  const response = await ownerPod(env)(
    new Request(`${env.BASE_URL}${INBOX_PATH}`, {
      headers: { accept: "application/ld+json" },
    }),
    env,
    ctx,
  );
  if (!response.ok) {
    await response.body?.cancel();
    return [];
  }
  const nodes = [await response.json()].flat() as Record<string, unknown>[];
  return nodes.flatMap((node) =>
    [node[LDP_CONTAINS] ?? []]
      .flat()
      .map((member) => (member as { "@id": string })["@id"]),
  );
}

/** Read a body, or give null when it is longer than the limit. */
async function readCapped(request: Request): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (request.body === null) return new Uint8Array();
  for await (const chunk of request.body as ReadableStream<Uint8Array>) {
    length += chunk.byteLength;
    if (length > MAX_BYTES) return null;
    chunks.push(chunk);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

const refuse = (
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Response => new Response(message, { status, headers });

/** Serve the inbox and its notifications. */
export function createInbox(env: ConformanceEnv): Handler {
  const pod = publicPod(env);
  // Not the promise: a Worker cannot wait for the I/O of another request.
  let ready = false;

  return async (request, _env, ctx) => {
    const { pathname } = new URL(request.url);
    const isInbox = pathname === INBOX_PATH;
    const isPost = request.method === "POST";
    if (!READ_METHODS.has(request.method) && !(isInbox && isPost)) {
      return refuse(405, "Method Not Allowed", {
        allow: isInbox ? "GET, HEAD, OPTIONS, POST" : "GET, HEAD, OPTIONS",
      });
    }

    if (!ready) {
      await ensureInbox(env, ctx);
      ready = true;
    }

    const headers = new Headers();
    for (const name of FORWARDED_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    if (!isPost) {
      return pod(
        new Request(request.url, { method: request.method, headers }),
        env,
        ctx,
      );
    }

    const type = headers.get("content-type")?.split(";")[0]?.trim();
    if (type === undefined || !RDF_TYPES.has(type.toLowerCase())) {
      return refuse(415, "A notification must be JSON-LD or Turtle.");
    }
    const body = await readCapped(request);
    if (body === null) {
      return refuse(413, `A notification has at most ${MAX_BYTES} bytes.`);
    }
    if ((await listNotifications(env, ctx)).length >= MAX_NOTIFICATIONS) {
      return refuse(429, "This test inbox is full. It is emptied every day.");
    }
    return pod(
      new Request(request.url, {
        method: "POST",
        headers,
        body: body as BodyInit,
      }),
      env,
      ctx,
    );
  };
}

/** Delete every notification. The scheduled handler calls this once a day. */
export async function emptyInbox(
  env: ConformanceEnv,
  ctx: ExecutionContext,
): Promise<number> {
  const pod = ownerPod(env);
  const notifications = await listNotifications(env, ctx);
  for (const url of notifications) {
    const response = await pod(
      new Request(url, { method: "DELETE" }),
      env,
      ctx,
    );
    await response.body?.cancel();
  }
  return notifications.length;
}
