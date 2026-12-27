/**
 * `@dwk/standard-site` — publish a site's articles as
 * [Standard.site](https://standard.site) records in the AT Protocol account of
 * its owner. Bluesky then shows a link to an article with the name of the
 * publication, the author and the reading time.
 *
 * Endpoint package, in three parts:
 *
 * - {@link createStandardSite}: a `fetch`-compatible handler for the address that
 *   verifies the publication, and for the page where the owner connects the
 *   account. It is an OAuth client that may write two record types.
 * - {@link syncStandardSite}: one run of a scheduled job that makes the records
 *   equal to the public articles that the site passes.
 * - {@link standardSiteLinks}: the `<link>` elements for the pages. This part and
 *   the records are pure: `@dwk/standard-site/records` works in any build tool.
 *
 * State (the connection, and which records exist) lives in D1, never KV.
 *
 * @see spec/packages/standard-site.md
 * @packageDocumentation
 */

export { createStandardSite, type StandardSiteHandler } from "./handler.js";
export type {
  PublicationIcon,
  StandardSiteConfig,
  StandardSiteEnv,
} from "./config.js";
export { syncStandardSite, type SyncResult } from "./sync.js";
export {
  documentRecord,
  documentRkey,
  documentUri,
  publicationRecord,
  publicationUri,
  stableRkey,
  standardSiteLinks,
  verificationPath,
  type Publication,
  type StandardDocument,
  type StandardSiteLink,
  type StandardSiteRecord,
} from "./records.js";
export { StandardSiteLogEvent } from "./log.js";
export type { Logger, Metrics } from "@dwk/log";
