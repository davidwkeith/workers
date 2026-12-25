/**
 * `POST /api/v1/reports` — report an account, and posts of it, to its own server.
 * This server has no moderators, so only a forwarded report reaches a person. One
 * that is not forwarded is kept, and nothing is sent.
 *
 * Part of the opt-in write surface (`config.allowWrites`).
 *
 * @see https://docs.joinmastodon.org/methods/reports/
 * @see spec/packages/mastodon-api.md § Reports
 */

import { REPORT_CATEGORIES } from "./backend.js";
import { OWNER_ACCOUNT_ID } from "./config.js";
import {
  decodeRemoteAccountId,
  remoteAccountEntity,
  ruleEntities,
} from "./entities.js";
import { mastodonError, recordNotFound, unprocessable } from "./errors.js";
import type { RouteContext } from "./handler.js";
import { asBoolean, asList, asText, readParams } from "./params.js";
import { refuseWrite } from "./statuses-write.js";

/** Mastodon's own limit. */
const MAX_COMMENT_LENGTH = 1000;
/** Each post is one more question to the backend. */
const MAX_STATUSES = 40;

/** The ids in a list parameter, each one once. */
const ids = (value: unknown): readonly string[] => [
  ...new Set(asList(value).flatMap((id) => asText(id) || [])),
];

export async function handleCreateReport(ctx: RouteContext): Promise<Response> {
  const { allowWrites, backend } = ctx.config;
  if (!allowWrites || !backend?.report) return recordNotFound();
  const refusal = await refuseWrite(ctx, "write:reports");
  if (refusal) return refusal;

  // Ice Cubes puts the parameters in the query.
  const params = await readParams(ctx);
  const accountId = asText(params["account_id"]) ?? "";
  if (accountId === OWNER_ACCOUNT_ID) {
    return mastodonError(403, "This action is not allowed");
  }
  const actor = decodeRemoteAccountId(accountId);
  if (!actor) return recordNotFound();

  const comment = asText(params["comment"]) ?? "";
  // Characters as a person counts them, not UTF-16 units.
  if ([...comment].length > MAX_COMMENT_LENGTH) {
    return unprocessable(
      `Validation failed: Comment is too long (maximum is ${MAX_COMMENT_LENGTH} characters)`,
    );
  }
  // As in Mastodon, a rule makes the report one of a violation.
  const ruleIds = ids(params["rule_ids"]);
  const named =
    ruleIds.length > 0 ? "violation" : asText(params["category"]) || "other";
  const rules = ruleEntities(ctx.config).map((rule) => rule["id"]);
  if (
    named === "violation" &&
    (ruleIds.length === 0 || !ruleIds.every((id) => rules.includes(id)))
  ) {
    return unprocessable(
      "Validation failed: Rule ids does not reference valid rules",
    );
  }
  const category = REPORT_CATEGORIES.find((known) => known === named);
  if (!category) return unprocessable(`'${named}' is not a valid category`);
  const statusIds = ids(params["status_ids"]);
  if (statusIds.length > MAX_STATUSES) {
    return unprocessable(`Cannot report more than ${MAX_STATUSES} statuses`);
  }

  const forward = asBoolean(params["forward"]) ?? false;
  const report = await backend.report({
    actor,
    statusIds,
    comment,
    category,
    forward,
  });
  if (!report) return recordNotFound();
  return Response.json({
    id: report.id,
    action_taken: false,
    action_taken_at: null,
    category,
    comment,
    forwarded: forward,
    created_at: new Date(report.createdAt).toISOString(),
    status_ids: statusIds,
    rule_ids: ruleIds.length > 0 ? ruleIds : null,
    target_account: remoteAccountEntity(
      actor,
      await backend.actorProfile?.(actor),
    ),
  });
}
