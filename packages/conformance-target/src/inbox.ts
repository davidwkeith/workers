/**
 * A public Linked Data Notifications inbox, for the receiver tests of the LDN
 * suite (https://github.com/csarven/ldn-tests). The suite cannot sign in, so it
 * needs an inbox that everybody can add to and read.
 *
 * `@dwk/ldn` is the receiver: it says which types the inbox takes, and checks
 * each notification. A pod of its own (`/ldn`) stores and serves them, with a
 * real `.acl` document that lets everybody read. Only this module writes to it.
 *
 * Because the inbox is open to the internet:
 *
 * - it takes only RDF, so nobody can host a web page or a file here;
 * - a notification has a maximum size;
 * - there is a fixed number of places for notifications. The pod itself refuses
 *   to use a place twice, so parallel requests cannot go over the limit;
 * - it is emptied every day (`emptyInbox`).
 */

import {
  acceptPostHeader,
  NotificationProblem,
  parseNotification,
} from "@dwk/ldn";
import { createSolidPod } from "@dwk/solid-pod";

import type { ConformanceEnv } from "./config.js";
import { ownerWebId } from "./config.js";

/** Path of the inbox. */
export const INBOX_PATH = "/ldn/inbox/";

const MAX_BYTES = 64 * 1024;
const PLACES = 100;
const ALLOW_INBOX = "GET, HEAD, OPTIONS, POST";
const ALLOW_NOTIFICATION = "GET, HEAD, OPTIONS";
const FORWARDED_HEADERS = ["accept", "if-none-match", "origin"] as const;

type Handler = (
  request: Request,
  env: ConformanceEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

/** The pod: as its owner sees it, or as everybody else does. */
function createPod(env: ConformanceEnv, asOwner: boolean): Handler {
  const webid = ownerWebId(env);
  return createSolidPod({
    baseUrl: `${env.BASE_URL}/ldn`,
    owner: webid,
    authenticate: () =>
      asOwner
        ? { webid, jti: crypto.randomUUID(), jkt: "conformance-inbox" }
        : null,
  });
}

const placeUrl = (env: ConformanceEnv, place: number): string =>
  `${env.BASE_URL}${INBOX_PATH}${place}`;

/** Make the inbox and its access rule, unless they are there. */
async function ensureInbox(
  env: ConformanceEnv,
  ctx: ExecutionContext,
): Promise<void> {
  const pod = createPod(env, true);
  const inbox = `${env.BASE_URL}${INBOX_PATH}`;
  const acl = `${inbox}.acl`;
  const existing = await pod(new Request(acl), env, ctx);
  await existing.body?.cancel();
  if (existing.ok) return;
  const documents = [
    [
      inbox,
      `@prefix dcterms: <http://purl.org/dc/terms/> .
<> dcterms:title "Public test inbox. It is emptied every day." .`,
    ],
    [
      acl,
      `@prefix acl: <http://www.w3.org/ns/auth/acl#> .
@prefix foaf: <http://xmlns.com/foaf/0.1/> .
<#public> a acl:Authorization ;
  acl:accessTo <${inbox}> ; acl:default <${inbox}> ;
  acl:agentClass foaf:Agent ; acl:mode acl:Read .`,
    ],
  ] as const;
  for (const [url, body] of documents) {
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
  }
}

/** Read a body, or give null when it is longer than the limit. */
async function readCapped(request: Request): Promise<string | null> {
  if (request.body === null) return "";
  const decoder = new TextDecoder();
  let text = "";
  let length = 0;
  for await (const chunk of request.body as ReadableStream<Uint8Array>) {
    length += chunk.byteLength;
    if (length > MAX_BYTES) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

const refuse = (
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Response => new Response(message, { status, headers });

/** The LDN receiver: check a notification, and store it in a free place. */
async function receive(
  request: Request,
  env: ConformanceEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  const body = await readCapped(request);
  if (body === null) {
    return refuse(413, `A notification has at most ${MAX_BYTES} bytes.`);
  }
  let mediaType: string;
  try {
    ({ mediaType } = await parseNotification(
      body,
      request.headers.get("content-type"),
      { baseIRI: `${env.BASE_URL}${INBOX_PATH}` },
    ));
  } catch (error) {
    if (!(error instanceof NotificationProblem)) throw error;
    return refuse(error.status, error.message, {
      "accept-post": acceptPostHeader(),
    });
  }

  const pod = createPod(env, true);
  // From a random place on, so that most requests need only one or two tries.
  const first = Math.floor(Math.random() * PLACES);
  for (let tried = 0; tried < PLACES; tried++) {
    const url = placeUrl(env, (first + tried) % PLACES);
    const stored = await pod(
      new Request(url, {
        method: "PUT",
        headers: { "content-type": mediaType, "if-none-match": "*" },
        body,
      }),
      env,
      ctx,
    );
    await stored.body?.cancel();
    if (stored.status === 201) {
      return new Response(null, { status: 201, headers: { location: url } });
    }
    // 412: there is a notification in this place already.
    if (stored.status !== 412) {
      throw new Error(`LDN inbox: PUT ${url} gave ${stored.status}`);
    }
  }
  return refuse(429, "This test inbox is full. It is emptied every day.");
}

/** Serve the inbox and its notifications. */
export function createInbox(env: ConformanceEnv): Handler {
  const pod = createPod(env, false);
  // Not the promise: a Worker cannot wait for the I/O of another request.
  let ready = false;

  return async (request, _env, ctx) => {
    const isInbox = new URL(request.url).pathname === INBOX_PATH;
    const allow = isInbox ? ALLOW_INBOX : ALLOW_NOTIFICATION;
    if (!allow.split(", ").includes(request.method)) {
      return refuse(405, "Method Not Allowed", { allow });
    }
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          allow,
          ...(isInbox ? { "accept-post": acceptPostHeader() } : {}),
        },
      });
    }

    if (!ready) {
      await ensureInbox(env, ctx);
      ready = true;
    }
    if (request.method === "POST") return receive(request, env, ctx);

    const headers = new Headers();
    for (const name of FORWARDED_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return pod(
      new Request(request.url, { method: request.method, headers }),
      env,
      ctx,
    );
  };
}

/** Delete every notification. The scheduled handler calls this once a day. */
export async function emptyInbox(
  env: ConformanceEnv,
  ctx: ExecutionContext,
): Promise<void> {
  const pod = createPod(env, true);
  const failed: string[] = [];
  for (let place = 0; place < PLACES; place++) {
    const url = placeUrl(env, place);
    const response = await pod(
      new Request(url, { method: "DELETE" }),
      env,
      ctx,
    );
    await response.body?.cancel();
    if (!response.ok && response.status !== 404) {
      failed.push(`${url} (${response.status})`);
    }
  }
  if (failed.length > 0) {
    throw new Error(`LDN inbox: could not delete ${failed.join(", ")}`);
  }
}
