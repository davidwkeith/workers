/**
 * The page for the manual run of `@dwk/atproto-oauth` with a real account
 * (conformance/atproto-oauth-qa.md): the sign-in form, or who is signed in.
 */

import { createAtprotoSessionReader } from "@dwk/atproto-oauth";

import type { ConformanceEnv } from "./config.js";

export const ATPROTO_SIGN_IN_PATH = "/atproto-sign-in";

type Handler = (
  request: Request,
  env: ConformanceEnv,
  ctx: ExecutionContext,
) => Promise<Response>;

const RETURN_TO = `<input type="hidden" name="return_to" value="${ATPROTO_SIGN_IN_PATH}">`;

/** Serve the test page. */
export function createAtprotoSignInPage(env: ConformanceEnv): Handler {
  const readSession = createAtprotoSessionReader({ baseUrl: env.BASE_URL });
  return async (request) => {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "GET" },
      });
    }
    const visitor = await readSession(request, env);
    // Only letters and `_` can go into the page.
    const error = /^[a-z_]+$/.exec(
      new URL(request.url).searchParams.get("atproto_error") ?? "",
    )?.[0];
    // A verified handle and DID have no character that HTML gives a meaning to.
    const body = visitor
      ? `<p>Signed in as <strong>${visitor.handle ?? "an account without a verified handle"}</strong> (<code>${visitor.did}</code>).</p>
<form method="post" action="/atproto/logout">${RETURN_TO}<button>Sign out</button></form>`
      : `${error ? `<p role="alert">Sign-in failed: <code>${error}</code></p>` : ""}
<form method="post" action="/atproto/login">
<label>Handle <input name="handle" autocomplete="username" required></label>
${RETURN_TO}<button>Sign in</button></form>`;
    return new Response(
      `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>AT Protocol sign-in test</title></head>
<body><main><h1>AT Protocol sign-in test</h1>
${body}</main></body></html>
`,
      {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          // The policy of an Anglesite page, so that the run covers it.
          "content-security-policy":
            "default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        },
      },
    );
  };
}
