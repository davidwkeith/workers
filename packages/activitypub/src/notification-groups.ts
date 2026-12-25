/**
 * The grouped notifications of the owner's Mastodon apps, over the `inbox` table
 * of the actor's Durable Object: the likes of one post, the boosts of one post,
 * and the new followers, each in periods of 12 hours.
 *
 * Nothing about a group is stored. Its key names the type, the post and the
 * period, so a row is in the same group for every request, and a dismissed row
 * is in none.
 *
 * @see spec/packages/activitypub.md § Grouped notifications
 */

/** How long a group lasts, as in Mastodon. The periods start at 0:00 and 12:00 UTC. */
const GROUP_PERIOD_MS = 12 * 60 * 60 * 1000;
/** Most accounts that a group in the list names, as in Mastodon. */
const MAX_SAMPLE = 8;
/** Rows in one read of the list, and the most reads for one page. */
const BATCH = 200;
const MAX_BATCHES = 50;

/** The activity types behind each type that has groups. */
const GROUPED_ACTIVITIES = {
  favourite: ["Like", "EmojiReact"],
  reblog: ["Announce"],
  follow: ["Follow", "Join"],
} as const;
type GroupedType = keyof typeof GROUPED_ACTIVITIES;

/**
 * SQL for the app's id of an inbox row (`encodeSnowflake`), as a number. It is
 * larger than JavaScript can hold exactly, so it comes and goes as text.
 */
const ROW_ID = "(inbox.received_at * 65536 + inbox.seq % 32768)";
const NUMBER = "CAST(? AS INTEGER)";
/**
 * The table, read by time. SQLite does not know how few rows a period has, and
 * reads all of the inbox when it can choose.
 */
const INBOX = "inbox INDEXED BY idx_inbox_received_at";

/** A part of a query on `inbox`. */
export interface RowFilter {
  readonly where: string;
  readonly params: readonly (string | number)[];
}

/** What the group of a row depends on. */
export interface RowSource {
  readonly sql: SqlStorage;
  /** SQL for the activity type of an inbox row. */
  readonly type: string;
  isDeleted(post: string): boolean;
}

/** What the Durable Object knows that is not in this file. */
export interface NotificationSource extends RowSource {
  /** The rows that the owner's apps show as notifications. */
  readonly shown: RowFilter;
  /** SQL for the actor of an inbox row. */
  readonly actor: string;
  /**
   * Whether a row that {@link shown} chose is a notification. Only a post can be
   * none: it names the owner's address, but perhaps not as a reply or a mention.
   */
  isNotification(seq: number): boolean;
}

export interface NotificationGroup {
  readonly key: string;
  /** How many notifications it has, on whatever page they are. */
  readonly count: number;
  /** The `seq` of the newest one. */
  readonly latest: number;
  /** The id of the oldest one that is not older than the page. */
  readonly pageMinId: string;
  /** Who caused them, the latest first, {@link MAX_SAMPLE} at most. */
  readonly actors: readonly string[];
}

export interface GroupPage {
  /** Newest first. */
  readonly groups: readonly NotificationGroup[];
  /** The ids to continue from, `null` when no row was read. */
  readonly first: string | null;
  readonly last: string | null;
}

/** Ids of notifications or posts, as an app sends them. */
export interface GroupBounds {
  readonly maxId?: string | null;
  readonly sinceId?: string | null;
  /** Read upwards from here. */
  readonly minId?: string | null;
}

/** The members of one group, before {@link NotificationSource.shown}. */
interface Group extends RowFilter {
  readonly key: string;
}

type ListedRow = {
  seq: number;
  id: string;
  received_at: number;
  type: string;
  target: string | null;
};

/** The time in an id, or `null` for what is no id. */
function timeOf(id: string | null | undefined): number | null {
  return id && /^\d{1,19}$/.test(id) ? Number(BigInt(id) >> 16n) : null;
}

/** The id that the app has for the owner's post, unless it was deleted. */
function statusId(source: RowSource, post: string): string | null {
  const [row] = source.sql
    .exec<{ id: string }>(
      `SELECT CAST(published_at * 65536 + 32768 + seq % 32768 AS TEXT) AS id
         FROM outbox WHERE json_extract(json, '$.object.id') = ?
         ORDER BY seq LIMIT 1`,
      post,
    )
    .toArray();
  return row && !source.isDeleted(post) ? row.id : null;
}

/** The post behind an id from {@link statusId}. */
function postOf(source: NotificationSource, id: string): string | null {
  const [row] = source.sql
    .exec<{ post: string | null }>(
      `SELECT json_extract(json, '$.object.id') AS post FROM outbox
         WHERE published_at = ?
           AND published_at * 65536 + 32768 + seq % 32768 = ${NUMBER}`,
      timeOf(id),
      id,
    )
    .toArray();
  return row?.post && statusId(source, row.post) === id ? row.post : null;
}

const single = (id: string): Group => ({
  key: `ungrouped-${id}`,
  where: `inbox.received_at = ? AND ${ROW_ID} = ${NUMBER}`,
  params: [timeOf(id)!, id],
});

function groupOf(
  source: RowSource,
  type: GroupedType,
  period: number,
  post?: { readonly id: string; readonly iri: string },
): Group {
  const activities = GROUPED_ACTIVITIES[type];
  return {
    key: [type, ...(post ? [post.id] : []), period].join("-"),
    where: `inbox.received_at >= ? AND inbox.received_at < ?
      AND ${source.type} IN (${activities.map(() => "?").join(", ")})
      ${post ? "AND inbox.target = ?" : ""}`,
    params: [
      period * GROUP_PERIOD_MS,
      (period + 1) * GROUP_PERIOD_MS,
      ...activities,
      ...(post ? [post.iri] : []),
    ],
  };
}

/** The group with this key, or `null` when the key names none. */
function groupByKey(source: NotificationSource, key: string): Group | null {
  const [, alone] = /^ungrouped-(\d{1,19})$/.exec(key) ?? [];
  if (alone) return single(alone);
  const [, follows] = /^follow-(\d{1,9})$/.exec(key) ?? [];
  if (follows) return groupOf(source, "follow", Number(follows));
  const [, type, id, period] =
    /^(favourite|reblog)-(\d{1,19})-(\d{1,9})$/.exec(key) ?? [];
  const iri = id && postOf(source, id);
  return id && iri
    ? groupOf(source, type as GroupedType, Number(period), { id, iri })
    : null;
}

/** The ids of the posts that were looked up for one request. */
type StatusIds = Map<string, string | null>;

/**
 * The group of a row. A like or a boost of a post that the app cannot open has
 * none, and stands alone.
 */
function groupOfRow(
  source: RowSource,
  row: ListedRow,
  groupedTypes: readonly string[],
  ids: StatusIds,
): Group {
  const type = (Object.keys(GROUPED_ACTIVITIES) as GroupedType[]).find((name) =>
    (GROUPED_ACTIVITIES[name] as readonly string[]).includes(row.type),
  );
  if (!type || !groupedTypes.includes(type)) return single(row.id);
  const period = Math.floor(row.received_at / GROUP_PERIOD_MS);
  if (type === "follow") return groupOf(source, type, period);
  const { target: iri } = row;
  if (iri === null) return single(row.id);
  let id = ids.get(iri);
  if (id === undefined) {
    id = statusId(source, iri);
    ids.set(iri, id);
  }
  return id === null
    ? single(row.id)
    : groupOf(source, type, period, { id, iri });
}

/** The keys of the groups that these rows are in, in the same order. */
export function groupKeys(
  source: RowSource,
  seqs: readonly number[],
): string[] {
  const ids: StatusIds = new Map();
  return seqs.map((seq) => {
    const row = source.sql
      .exec<ListedRow>(
        `SELECT seq, CAST(${ROW_ID} AS TEXT) AS id, received_at,
                ${source.type} AS type, target
           FROM inbox WHERE seq = ?`,
        seq,
      )
      .one();
    return groupOfRow(source, row, Object.keys(GROUPED_ACTIVITIES), ids).key;
  });
}

/** SQL for the ids on one side of another id; an `id` that is none is no bound. */
function bound(id: string | null | undefined, sign: "<" | ">"): RowFilter {
  const time = timeOf(id);
  return time === null
    ? { where: "1 = 1", params: [] }
    : {
        // The time by itself too, because it has an index.
        where: `inbox.received_at ${sign}= ? AND ${ROW_ID} ${sign} ${NUMBER}`,
        params: [time, id!],
      };
}

/**
 * The rows between the bounds that can be a notification, in the order that they
 * ask for. One that is none is there too: the next page goes on after it.
 */
function* listedRows(
  source: NotificationSource,
  { maxId, sinceId, minId }: GroupBounds,
): Generator<ListedRow & { readonly isShown: boolean }> {
  const isUpwards = timeOf(minId) !== null;
  const order = isUpwards ? "ASC" : "DESC";
  let from = isUpwards ? bound(minId, ">") : bound(maxId, "<");
  const to = isUpwards ? bound(maxId, "<") : bound(sinceId, ">");
  for (let read = 0; read < MAX_BATCHES; read += 1) {
    const rows = source.sql
      .exec<ListedRow>(
        `SELECT seq, CAST(${ROW_ID} AS TEXT) AS id, received_at,
                ${source.type} AS type, target
           FROM ${INBOX}
           WHERE ${from.where} AND ${to.where} AND ${source.shown.where}
           ORDER BY received_at ${order}, ${ROW_ID} ${order} LIMIT ${BATCH}`,
        ...from.params,
        ...to.params,
        ...source.shown.params,
      )
      .toArray();
    for (const row of rows) {
      const isShown = row.type !== "Create" || source.isNotification(row.seq);
      yield { ...row, isShown };
    }
    if (rows.length < BATCH) return;
    from = bound(rows.at(-1)!.id, isUpwards ? ">" : "<");
  }
}

/** The shown members of a group, as a query to select from. */
const membersOf = (source: NotificationSource, group: Group) => ({
  sql: `(SELECT ${ROW_ID} AS id, seq, ${source.actor} AS actor FROM ${INBOX}
           WHERE ${group.where} AND ${source.shown.where})`,
  params: [...group.params, ...source.shown.params],
});

/** The id of the newest member, `null` for an empty group. */
function newestIn(source: NotificationSource, group: Group): string | null {
  const members = membersOf(source, group);
  return source.sql
    .exec<{ id: string | null }>(
      `SELECT CAST(MAX(id) AS TEXT) AS id FROM ${members.sql}`,
      ...members.params,
    )
    .one().id;
}

/** `pageMinId` is the oldest id of the page, absent for a group by itself. */
function describeGroup(
  source: NotificationSource,
  group: Group,
  pageMinId = "0",
): NotificationGroup | null {
  const members = membersOf(source, group);
  const [newest] = source.sql
    .exec<{ seq: number }>(
      `SELECT seq FROM ${members.sql} ORDER BY id DESC LIMIT 1`,
      ...members.params,
    )
    .toArray();
  if (!newest) return null;
  const { count, oldest } = source.sql
    .exec<{ count: number; oldest: string }>(
      `SELECT COUNT(*) AS count,
              CAST(MIN(CASE WHEN id >= ${NUMBER} THEN id END) AS TEXT) AS oldest
         FROM ${members.sql}`,
      pageMinId,
      ...members.params,
    )
    .one();
  return {
    key: group.key,
    count,
    latest: newest.seq,
    pageMinId: oldest,
    actors: actorsIn(source, group, { limit: MAX_SAMPLE }).map(
      ({ actor }) => actor,
    ),
  };
}

/** Who caused the members of a group, the latest first, each of them once. */
function actorsIn(
  source: NotificationSource,
  group: Group,
  { limit, maxId, sinceId, minId }: GroupBounds & { readonly limit: number },
): readonly { readonly actor: string; readonly id: string }[] {
  const members = membersOf(source, group);
  const isUpwards = timeOf(minId) !== null;
  const bounds = (
    [
      [maxId, "<"],
      [sinceId, ">"],
      [minId, ">"],
    ] as const
  ).flatMap(([id, sign]) => (id && timeOf(id) !== null ? [{ id, sign }] : []));
  const rows = source.sql
    .exec<{ actor: string; id: string }>(
      `SELECT actor, CAST(MAX(id) AS TEXT) AS id FROM ${members.sql}
         WHERE actor IS NOT NULL
         GROUP BY actor
         HAVING ${["1 = 1", ...bounds.map(({ sign }) => `MAX(id) ${sign} ${NUMBER}`)].join(" AND ")}
         ORDER BY MAX(id) ${isUpwards ? "ASC" : "DESC"} LIMIT ?`,
      ...members.params,
      ...bounds.map(({ id }) => id),
      limit,
    )
    .toArray();
  return isUpwards ? rows.reverse() : rows;
}

/**
 * One page of groups. A group is in the list once, where its newest member is:
 * a page further down does not show it again.
 */
export function listGroups(
  source: NotificationSource,
  query: GroupBounds & {
    readonly limit: number;
    readonly groupedTypes: readonly string[];
  },
): GroupPage {
  const ids: StatusIds = new Map();
  const newest = new Map<string, string | null>();
  const found: { readonly group: Group; readonly id: string }[] = [];
  let first: string | null = null;
  let last: string | null = null;
  for (const row of listedRows(source, query)) {
    first ??= row.id;
    last = row.id;
    if (!row.isShown) continue;
    const group = groupOfRow(source, row, query.groupedTypes, ids);
    if (!newest.has(group.key)) {
      newest.set(group.key, newestIn(source, group));
    }
    if (newest.get(group.key) !== row.id) continue;
    found.push({ group, id: row.id });
    if (found.length >= query.limit) break;
  }
  if (timeOf(query.minId) !== null) {
    found.reverse();
    [first, last] = [last, first];
  }
  const oldest = found.at(-1)?.id;
  return {
    groups: found.flatMap(
      ({ group }) => describeGroup(source, group, oldest) ?? [],
    ),
    first,
    last,
  };
}

/** How many groups have a member that is newer than `sinceId`, up to `limit`. */
export function countGroups(
  source: NotificationSource,
  query: {
    readonly limit: number;
    readonly sinceId?: string | null;
    readonly groupedTypes: readonly string[];
  },
): number {
  const ids: StatusIds = new Map();
  const keys = new Set<string>();
  for (const row of listedRows(source, { sinceId: query.sinceId })) {
    if (keys.size >= query.limit) break;
    if (!row.isShown) continue;
    keys.add(groupOfRow(source, row, query.groupedTypes, ids).key);
  }
  return keys.size;
}

/** The group with this key, or `null` when no notification is in it. */
export function readGroup(
  source: NotificationSource,
  key: string,
): NotificationGroup | null {
  const group = groupByKey(source, key);
  const read = group && describeGroup(source, group);
  return read && source.isNotification(read.latest) ? read : null;
}

/** One page of the accounts in a group, or `null` for a key with no group. */
export function listGroupActors(
  source: NotificationSource,
  key: string,
  query: GroupBounds & { readonly limit: number },
): ReturnType<typeof actorsIn> | null {
  const group = readGroup(source, key) && groupByKey(source, key);
  return group && actorsIn(source, group, query);
}

/** Dismiss every notification that is in the group now. */
export function dismissGroup(source: NotificationSource, key: string): void {
  const group = readGroup(source, key) && groupByKey(source, key);
  if (!group) return;
  const members = membersOf(source, group);
  source.sql.exec(
    `UPDATE inbox SET dismissed_at = ? WHERE seq IN (SELECT seq FROM ${members.sql})`,
    Date.now(),
    ...members.params,
  );
}
