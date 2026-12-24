/**
 * Runs the official Model Context Protocol conformance suite
 * (https://github.com/modelcontextprotocol/conformance) against `@dwk/mcp`.
 *
 * The suite talks to a server over HTTP and expects tools with fixed names, so
 * this script serves `createMcp` with those tools on localhost and runs the
 * suite against it. It runs the scenarios for what `@dwk/mcp` implements: the
 * lifecycle, `ping` and tools, at protocol version 2025-06-18.
 *
 * Usage (after `pnpm build`):
 *   node scripts/conformance/mcp-suite.mjs           # exit 1 on a failure
 *   node scripts/conformance/mcp-suite.mjs --serve   # only start the server
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createMcp } from "../../packages/mcp/dist/index.js";

const SUITE = "@modelcontextprotocol/conformance@0.2.0";
const SPEC_VERSION = "2025-06-18";

/**
 * Not run, because `@dwk/mcp` v1 is tools-only and says so in `initialize`:
 * logging, completion, resources, prompts, sampling, elicitation, progress and
 * SSE streams. `dns-rebinding-protection` is for servers on localhost.
 */
const SCENARIOS = [
  "server-initialize",
  "ping",
  "tools-list",
  "tools-call-simple-text",
  "tools-call-image",
  "tools-call-audio",
  "tools-call-embedded-resource",
  "tools-call-mixed-content",
  "tools-call-error",
];

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const WAV = "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";

const tool = (name, description, result) => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
  requiredScope: "",
  handler: () => result,
});

const TOOLS = [
  tool("test_simple_text", "Returns text.", {
    content: [
      { type: "text", text: "This is a simple text response for testing." },
    ],
  }),
  tool("test_image_content", "Returns an image.", {
    content: [{ type: "image", data: PNG, mimeType: "image/png" }],
  }),
  tool("test_audio_content", "Returns audio.", {
    content: [{ type: "audio", data: WAV, mimeType: "audio/wav" }],
  }),
  tool("test_embedded_resource", "Returns an embedded resource.", {
    content: [
      {
        type: "resource",
        resource: {
          uri: "test://embedded-resource",
          mimeType: "text/plain",
          text: "This is an embedded resource content.",
        },
      },
    ],
  }),
  tool("test_multiple_content_types", "Returns several content types.", {
    content: [
      { type: "text", text: "Multiple content types test:" },
      { type: "image", data: PNG, mimeType: "image/png" },
      {
        type: "resource",
        resource: {
          uri: "test://mixed-content-resource",
          mimeType: "application/json",
          text: '{"test":"data","value":123}',
        },
      },
    ],
  }),
  tool("test_error_handling", "Always reports an error.", {
    isError: true,
    content: [
      {
        type: "text",
        text: "This tool intentionally returns an error for testing",
      },
    ],
  }),
];

/** Serve the handler on a free localhost port. */
async function serve() {
  const handle = createMcp({
    serverInfo: { name: "@dwk/mcp conformance", version: "1.0.0" },
    tools: TOOLS,
  });
  const server = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
    const response = await handle(
      new Request(`http://localhost${incoming.url}`, {
        method: incoming.method,
        headers: incoming.headers,
        ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

const server = await serve();
const url = `http://127.0.0.1:${server.address().port}/mcp`;

if (process.argv.includes("--serve")) {
  console.log(url);
} else {
  // The suite writes a results directory where it runs.
  const cwd = mkdtempSync(join(tmpdir(), "mcp-conformance-"));
  const failed = [];
  for (const scenario of SCENARIOS) {
    console.log(`\n== ${scenario}`);
    const child = spawn(
      "npx",
      [
        "--yes",
        SUITE,
        "server",
        ...["--url", url],
        ...["--scenario", scenario],
        ...["--spec-version", SPEC_VERSION],
      ],
      { cwd, stdio: "inherit" },
    );
    const [code] = await once(child, "exit");
    if (code !== 0) failed.push(scenario);
  }
  rmSync(cwd, { recursive: true, force: true });
  server.close();
  server.closeAllConnections();
  console.log(
    failed.length === 0
      ? `\nmcp: all ${SCENARIOS.length} scenarios passed.`
      : `\nmcp: failing scenario(s): ${failed.join(", ")}`,
  );
  process.exitCode = failed.length === 0 ? 0 : 1;
}
