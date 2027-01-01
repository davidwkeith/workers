/**
 * `@dwk/solid-pod` — edge-native Solid Pod.
 *
 * A stateless Worker front door over a per-pod Durable Object that is the
 * consistency, authz, and notification authority, with R2 for blob bodies. This
 * is the only `@dwk` package that ships a Durable Object.
 *
 * The package is **not** protocol-agnostic: it is the Solid Protocol endpoint,
 * composing the reusable libs `@dwk/dpop` (edge DPoP validation), `@dwk/rdf`
 * (Turtle/JSON-LD content negotiation), `@dwk/wac` (access control), and
 * `@dwk/store` (DO-SQLite quads + R2 copy-on-write blobs). v1 is a **Resource
 * Server only** (no OIDC OP) and runs **one Durable Object per pod** (no
 * sharding).
 *
 * @see spec/packages/solid-pod.md
 * @packageDocumentation
 */

export {
  createSolidPod,
  createSolidPodWebdav,
  createSolidPodWebdavCredentials,
  type SolidPodHandler,
} from "./handler.js";
export { createSolidPodGc, type SolidPodGcHandler } from "./gc.js";
export { SolidPodObject } from "./pod.js";
export { createSolidPodMcpTools } from "./mcp-tools.js";
export type { SolidPodMcpToolsConfig } from "./mcp-tools.js";

export {
  resolveConfig,
  type SolidPodConfig,
  type SolidPodWebdavConfig,
  type SolidPodEnv,
  type SolidPodGcEnv,
  type AuthContext,
  type ResolvedConfig,
  type Jwks,
} from "./config.js";

export { calendarEventToQuads, quadsToCalendarEvent } from "./event.js";

export { SolidPodLogEvent } from "./log.js";
export type { Logger, Metrics } from "@dwk/log";
