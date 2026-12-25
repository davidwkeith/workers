import { describe, expect, it } from "vitest";

import type { ClientRecord } from "@dwk/oauth";

import type { MastodonApiConfig } from "./config.js";
import {
  TRANSPARENT_PIXEL,
  applicationEntity,
  compatibilityVersion,
  credentialAccountEntity,
  decodeRemoteAccountId,
  encodeRemoteAccountId,
  instanceV1Entity,
  instanceV2Entity,
  markerEntity,
  notificationEntity,
  relationshipEntity,
  remoteAccountEntity,
  statusEntity,
} from "./entities.js";
import { encodeSnowflake } from "./snowflake.js";
import type { BackendEntry } from "./backend.js";

const record: ClientRecord = {
  clientId: "client-1",
  clientIdIssuedAt: 1_700_000_000,
  clientSecret: "hash-of-secret",
  metadata: {
    client_name: "Tusky",
    redirect_uris: ["app://oauth-callback", "urn:ietf:wg:oauth:2.0:oob"],
    scope: "read write follow push",
    client_uri: "https://tusky.app",
  },
};

const config: MastodonApiConfig = {
  baseUrl: "https://owner.example",
  instance: {
    title: "Owner's site",
    description: "A personal site",
    contactEmail: "me@owner.example",
    languages: ["en"],
    thumbnail: "https://owner.example/thumb.png",
  },
  account: {
    username: "owner",
    displayName: "The Owner",
    note: "<p>hi</p>",
    url: "https://owner.example/@owner",
    avatar: "https://owner.example/avatar.png",
    createdAt: "2024-01-01T00:00:00.000Z",
  },
  approveAuthorization: async () => ({ approved: true }),
  softwareVersion: "0.1.0",
};

const minimal: MastodonApiConfig = {
  baseUrl: "https://owner.example",
  instance: { title: "Owner's site" },
  account: { username: "owner" },
  approveAuthorization: async () => ({ approved: true }),
};

describe("applicationEntity", () => {
  it("emits the registration response with one-time credentials", () => {
    expect(applicationEntity(record, { clientSecret: "plaintext" })).toEqual({
      id: "1700000000",
      name: "Tusky",
      website: "https://tusky.app",
      redirect_uri: "app://oauth-callback\nurn:ietf:wg:oauth:2.0:oob",
      redirect_uris: ["app://oauth-callback", "urn:ietf:wg:oauth:2.0:oob"],
      scopes: ["read", "write", "follow", "push"],
      client_id: "client-1",
      client_secret: "plaintext",
    });
  });

  it("omits credentials (and never emits vapid_key) without the secret", () => {
    const entity = applicationEntity(record);
    expect(entity).not.toHaveProperty("client_id");
    expect(entity).not.toHaveProperty("client_secret");
    expect(entity).not.toHaveProperty("vapid_key");
    expect(entity.name).toBe("Tusky");
  });
});

describe("credentialAccountEntity", () => {
  it("emits every required field from a full config", () => {
    const counts = { followers: 2, following: 3, statuses: 5 };
    expect(credentialAccountEntity(config, { counts })).toEqual({
      id: "1",
      username: "owner",
      acct: "owner",
      display_name: "The Owner",
      locked: false,
      bot: false,
      discoverable: true,
      indexable: false,
      group: false,
      created_at: "2024-01-01T00:00:00.000Z",
      note: "<p>hi</p>",
      url: "https://owner.example/@owner",
      uri: "https://owner.example/users/owner",
      avatar: "https://owner.example/avatar.png",
      avatar_static: "https://owner.example/avatar.png",
      header: TRANSPARENT_PIXEL,
      header_static: TRANSPARENT_PIXEL,
      followers_count: 2,
      following_count: 3,
      statuses_count: 5,
      last_status_at: null,
      hide_collections: false,
      emojis: [],
      fields: [],
      feature_approval: { automatic: [], manual: [], current_user: "missing" },
      source: {
        privacy: "public",
        sensitive: false,
        language: null,
        note: "hi",
        fields: [],
        follow_requests_count: 0,
        quote_policy: "public",
        indexable: false,
      },
    });
  });

  it("applies defaults for a minimal config", () => {
    const entity = credentialAccountEntity(minimal, {
      counts: { followers: 0, following: 0, statuses: 0 },
    });
    expect(entity.display_name).toBe("owner");
    expect(entity.note).toBe("");
    expect(entity.url).toBe("https://owner.example/users/owner");
    expect(entity.uri).toBe("https://owner.example/users/owner");
    expect(entity.avatar).toBe(TRANSPARENT_PIXEL);
    expect(entity.created_at).toBe("1970-01-01T00:00:00.000Z");
  });
});

describe("credentialAccountEntity with a backend profile", () => {
  it("shows the backend's profile, and gives clients the text to edit", () => {
    const entity = credentialAccountEntity(config, {
      counts: { followers: 0, following: 0, statuses: 0 },
      profile: {
        displayName: "New name",
        note: "<p><strong>new</strong></p>",
        fields: [{ name: "Blog", value: '<a href="https://b.example/">b</a>' }],
        source: {
          note: "**new**",
          fields: [{ name: "Blog", value: "https://b.example/" }],
        },
      },
    });
    expect(entity).toMatchObject({
      display_name: "New name",
      note: "<p><strong>new</strong></p>",
      fields: [
        {
          name: "Blog",
          value: '<a href="https://b.example/">b</a>',
          verified_at: null,
        },
      ],
      source: {
        note: "**new**",
        fields: [
          { name: "Blog", value: "https://b.example/", verified_at: null },
        ],
      },
    });
  });
});

describe("instance entities", () => {
  it("builds the compatibility version string", () => {
    expect(compatibilityVersion(config)).toBe(
      "4.3.0 (compatible; dwk-workers/0.1.0)",
    );
    expect(compatibilityVersion(minimal)).toBe(
      "4.3.0 (compatible; dwk-workers/0)",
    );
  });

  it("emits v1 without a streaming URL and with closed registrations", () => {
    const v1 = instanceV1Entity(config, "owner.example", false, null);
    expect(v1.uri).toBe("owner.example");
    expect(v1.title).toBe("Owner's site");
    expect(v1.email).toBe("me@owner.example");
    expect(v1.urls).toEqual({});
    expect(v1.stats).toEqual({
      user_count: 1,
      status_count: 0,
      domain_count: 0,
    });
    expect(v1.registrations).toBe(false);
    expect(v1.version).toBe("4.3.0 (compatible; dwk-workers/0.1.0)");
    expect(v1.rules).toEqual([]);
  });

  it("emits v2 with domain, usage, and closed registrations", () => {
    const v2 = instanceV2Entity(config, "owner.example", false, null);
    expect(v2.domain).toBe("owner.example");
    expect(v2.usage).toEqual({ users: { active_month: 1 } });
    // Mastodon 4.3.0 has this number. Apps ask for more from a higher one.
    expect(v2.version).toBe("4.3.0 (compatible; dwk-workers/0.1.0)");
    expect(v2.api_versions).toEqual({ mastodon: 2 });
    expect(v2.icon).toEqual([]);
    expect(v2.registrations).toEqual({
      enabled: false,
      approval_required: true,
      message: null,
    });
    expect(v2.contact).toEqual({ email: "me@owner.example", account: null });
    expect(v2.rules).toEqual([]);
    expect(v2.configuration).toMatchObject({ translation: { enabled: false } });
  });

  it("always gives v2 a thumbnail URL, which is not nullable there", () => {
    expect(
      instanceV2Entity(minimal, "owner.example", false, null).thumbnail,
    ).toEqual({
      url: TRANSPARENT_PIXEL,
    });
  });
});

describe("markerEntity", () => {
  it("serializes with an ISO timestamp", () => {
    expect(
      markerEntity({
        timeline: "home",
        lastReadId: "101",
        version: 3,
        updatedAt: 1_700_000_000,
      }),
    ).toEqual({
      last_read_id: "101",
      version: 3,
      updated_at: "2023-11-14T22:13:20.000Z",
    });
  });
});

describe("statusEntity", () => {
  const baseUrl = "https://owner.example";

  it("maps a Create/Note to a Status with sanitized content and CW", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_000, 1),
      receivedAt: 1_753_000_000_000,
      objectType: "Note",
      relayedBy: null,
      interactions: { replies: 2, favourites: 3, reblogs: 4 },
      actorProfiles: {
        "https://remote.example/users/alice": {
          actor: "https://remote.example/users/alice",
          name: "Alice Example",
          icon: "https://remote.example/alice.png",
        },
      },
      activity: {
        id: "https://remote.example/activities/1",
        type: "Create",
        actor: "https://remote.example/users/alice",
        object: {
          id: "https://remote.example/objects/1",
          type: "Note",
          content: "<p>hi <script>bad()</script></p>",
          summary: "cw text",
          sensitive: true,
          attachment: [
            {
              type: "Image",
              url: "https://remote.example/media/1.jpg",
              mediaType: "image/jpeg",
              name: "alt text",
            },
          ],
        },
      },
    };
    const status = statusEntity(entry, { baseUrl });
    expect(status.id).toBe(entry.id);
    expect(status.content).toBe("<p>hi </p>");
    expect(status.spoiler_text).toBe("cw text");
    expect(status.sensitive).toBe(true);
    expect((status.media_attachments as unknown[])[0]).toMatchObject({
      type: "image",
      url: "https://remote.example/media/1.jpg",
      description: "alt text",
    });
    expect((status.account as { acct: string }).acct).toContain("alice");
    expect((status.account as { display_name: string }).display_name).toBe(
      "Alice Example",
    );
    expect(status.replies_count).toBe(2);
    expect(status.favourites_count).toBe(3);
    expect(status.reblogs_count).toBe(4);
  });

  // Mastodon federates a post's link preview as a `Link` attachment with an
  // `href` and no `url`. An empty `url` made Ice Cubes reject the whole page.
  it("leaves out attachments without a usable media URL", () => {
    const media = {
      type: "Image",
      url: "https://remote.example/media/1.jpg",
      name: "alt text",
      blurhash: "LEHV6nWB2yk8",
    };
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_000, 5),
      receivedAt: 1_753_000_000_000,
      objectType: "Note",
      relayedBy: null,
      activity: {
        type: "Create",
        actor: "https://remote.example/users/alice",
        object: {
          id: "https://remote.example/objects/5",
          type: "Note",
          content: "<p>a link and a picture</p>",
          attachment: [
            { type: "Link", href: "https://news.example/story" },
            { type: "Image", url: "" },
            { type: "Image", url: "/relative.jpg" },
            { type: "Image", url: "javascript:alert(1)" },
            {
              type: "Video",
              url: [{ type: "Link", href: "https://x.example" }],
            },
            "https://remote.example/media/bare.jpg",
            null,
            media,
            { ...media, type: "constructor", name: ["x"], blurhash: 1 },
          ],
        },
      },
    };
    expect(statusEntity(entry, { baseUrl }).media_attachments).toEqual([
      {
        id: "0",
        type: "image",
        url: media.url,
        preview_url: media.url,
        description: "alt text",
        blurhash: media.blurhash,
        meta: {},
      },
      {
        id: "1",
        type: "unknown",
        url: media.url,
        preview_url: media.url,
        description: null,
        blurhash: null,
        meta: {},
      },
    ]);
  });

  /** A received post whose embedded object has the given extra fields. */
  function noteEntry(fields: Record<string, unknown>): BackendEntry {
    return {
      id: encodeSnowflake(1_753_000_000_000, 8),
      receivedAt: 1_753_000_000_000,
      objectType: "Note",
      relayedBy: null,
      activity: {
        type: "Create",
        actor: "https://remote.example/users/alice",
        object: {
          id: "https://remote.example/objects/8",
          type: "Note",
          content: "<p>hi</p>",
          ...fields,
        },
      },
    };
  }

  // Mastodon federates all media as `Document`; Ice Cubes skips `unknown`.
  it.each([
    ["Document", "image/jpeg", "image"],
    ["Document", "video/mp4", "video"],
    ["Document", "audio/mpeg", "audio"],
    ["Document", "IMAGE/PNG", "image"],
    ["Document", "application/pdf", "unknown"],
    ["Document", undefined, "unknown"],
    ["Document", ["image/png"], "unknown"],
    ["Image", "application/octet-stream", "image"],
  ])("maps a %s with mediaType %j to %s", (type, mediaType, expected) => {
    const status = statusEntity(
      noteEntry({
        attachment: [
          { type, mediaType, url: "https://remote.example/media/1" },
        ],
      }),
      { baseUrl },
    );
    expect(status.media_attachments).toMatchObject([{ type: expected }]);
  });

  // Ice Cubes parses only dates with milliseconds, and shows "now" otherwise.
  it.each([
    ["2026-12-23T22:30:03Z", "2026-12-23T22:30:03.000Z"],
    ["2026-12-23T22:30:03.123456Z", "2026-12-23T22:30:03.123Z"],
    ["2026-12-23T14:30:03-08:00", "2026-12-23T22:30:03.000Z"],
    ["2026-12-23T22:30:03", "2026-12-23T22:30:03.000Z"],
    ["2026-12-23", "2026-12-23T00:00:00.000Z"],
    ["not a date", "2025-07-20T08:26:40.000Z"],
    ["Post 7", "2025-07-20T08:26:40.000Z"],
    [undefined, "2025-07-20T08:26:40.000Z"],
    [17, "2025-07-20T08:26:40.000Z"],
  ])("renders published %j as created_at %s", (published, expected) => {
    const status = statusEntity(noteEntry({ published }), { baseUrl });
    expect(status.created_at).toBe(expected);
  });

  it("renders a link preview as no media in a mention, a boost and a quote", () => {
    const object = {
      id: "https://remote.example/objects/6",
      type: "Note",
      content: "<p>read this</p>",
      inReplyTo: `${baseUrl}/users/owner/outbox/1`,
      attachment: { type: "Link", href: "https://news.example/story" },
    };
    const held = {
      id: encodeSnowflake(1_753_000_000_000, 6),
      authorIri: "https://remote.example/users/alice",
      authorIsOwner: false,
      object,
    };
    const base = {
      id: encodeSnowflake(1_753_000_000_000, 7),
      receivedAt: 1_753_000_000_000,
      objectType: "Note",
      relayedBy: null,
    };
    const actor = "https://remote.example/users/alice";
    const mention = notificationEntity(
      { ...base, activity: { type: "Create", actor, object } },
      { baseUrl },
    );
    const boost = statusEntity(
      {
        ...base,
        activity: { type: "Announce", actor, object: object.id },
        boost: held,
      },
      { baseUrl },
    );
    const quote = statusEntity(
      {
        ...base,
        activity: { type: "Create", actor, object: { type: "Note" } },
        quote: held,
      },
      { baseUrl },
    );
    const quoted = (quote.quote as { quoted_status: unknown }).quoted_status;
    for (const status of [mention?.status, boost.reblog, quoted]) {
      expect(status).toMatchObject({ media_attachments: [] });
    }
  });

  it("wraps a relayed_by row as a reblog attributed to the relaying group", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_001, 1),
      receivedAt: 1_753_000_000_001,
      objectType: "Note",
      relayedBy: "https://lemmy.example/c/birding",
      activity: {
        id: "https://remote.example/activities/2",
        type: "Create",
        actor: "https://remote.example/users/bob",
        object: {
          id: "https://remote.example/objects/2",
          type: "Note",
          content: "<p>bird</p>",
        },
      },
    };
    const status = statusEntity(entry, { baseUrl });
    expect((status.account as { acct: string }).acct).toContain("birding");
    expect(status.reblog).not.toBeNull();
    expect((status.reblog as { content: string }).content).toBe("<p>bird</p>");
  });

  it("fills in_reply_to_id/account from a resolved reply target (remote author)", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_050, 1),
      receivedAt: 1_753_000_000_050,
      objectType: "Note",
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/reply",
        type: "Create",
        actor: "https://remote.example/users/carol",
        object: {
          id: "https://remote.example/objects/reply",
          type: "Note",
          content: "<p>re</p>",
          inReplyTo: "https://other.example/notes/1",
        },
      },
      inReplyTo: {
        id: encodeSnowflake(1_753_000_000_010, 3),
        authorIri: "https://other.example/users/dan",
        authorIsOwner: false,
      },
    };
    const status = statusEntity(entry, { baseUrl });
    expect(status.in_reply_to_id).toBe(encodeSnowflake(1_753_000_000_010, 3));
    // Remote reply author → reversible remote account id.
    expect(status.in_reply_to_account_id).toBe(
      encodeRemoteAccountId("https://other.example/users/dan"),
    );
  });

  it("uses the owner account id for in_reply_to_account_id when replying to the owner's post", () => {
    const ownerAccount = { id: "1", acct: "owner" } as Record<string, unknown>;
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_051, 1),
      receivedAt: 1_753_000_000_051,
      objectType: "Note",
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/reply2",
        type: "Create",
        actor: "https://remote.example/users/carol",
        object: {
          id: "https://remote.example/objects/reply2",
          type: "Note",
          content: "<p>re owner</p>",
          inReplyTo: `${baseUrl}/users/owner/posts/1`,
        },
      },
      inReplyTo: {
        id: encodeSnowflake(1_753_000_000_005, 1, 1),
        authorIri: `${baseUrl}/users/owner`,
        authorIsOwner: true,
      },
    };
    const status = statusEntity(entry, { baseUrl, ownerAccount });
    expect(status.in_reply_to_account_id).toBe("1");
  });

  it("leaves in_reply_to_id null when the reply target was not resolved", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_052, 1),
      receivedAt: 1_753_000_000_052,
      objectType: "Note",
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/reply3",
        type: "Create",
        actor: "https://remote.example/users/carol",
        object: {
          id: "https://remote.example/objects/reply3",
          type: "Note",
          content: "<p>orphan reply</p>",
          inReplyTo: "https://unknown.example/notes/9",
        },
      },
    };
    const status = statusEntity(entry, { baseUrl });
    expect(status.in_reply_to_id).toBeNull();
    expect(status.in_reply_to_account_id).toBeNull();
  });

  it("hydrates a bare-IRI Announce boost from the resolved object", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_053, 1),
      receivedAt: 1_753_000_000_053,
      objectType: null,
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/boost",
        type: "Announce",
        actor: "https://remote.example/users/booster",
        object: "https://origin.example/notes/42",
      },
      boost: {
        id: encodeSnowflake(1_753_000_000_020, 7),
        authorIri: "https://origin.example/users/author",
        authorIsOwner: false,
        object: {
          id: "https://origin.example/notes/42",
          type: "Note",
          content: "<p>original</p>",
        },
      },
    };
    const status = statusEntity(entry, { baseUrl });
    // The outer boost shell is content-less; the account is the booster.
    expect(status.content).toBe("");
    expect((status.account as { acct: string }).acct).toContain("booster");
    // The reblog carries the hydrated original with its real author.
    const reblog = status.reblog as Record<string, unknown>;
    expect(reblog).not.toBeNull();
    expect(reblog.content).toBe("<p>original</p>");
    expect(reblog.id).toBe(encodeSnowflake(1_753_000_000_020, 7));
    expect((reblog.account as { acct: string }).acct).toContain("author");
  });

  it("leaves a bare-IRI Announce content-less when the boost was not resolved", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_054, 1),
      receivedAt: 1_753_000_000_054,
      objectType: null,
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/boost2",
        type: "Announce",
        actor: "https://remote.example/users/booster",
        object: "https://origin.example/notes/unknown",
      },
    };
    const status = statusEntity(entry, { baseUrl });
    expect(status.content).toBe("");
    expect(status.reblog).toBeNull();
  });

  it("never gives a row id as the url of a boost", () => {
    const entry = (id?: string): BackendEntry => ({
      id: encodeSnowflake(1_753_000_000_002, 1),
      receivedAt: 1_753_000_000_002,
      objectType: null,
      relayedBy: null,
      activity: {
        ...(id ? { id } : {}),
        type: "Announce",
        actor: "https://remote.example/users/booster",
        object: "https://origin.example/notes/unknown",
      },
    });
    const id = "https://remote.example/activities/boost3";
    const status = statusEntity(entry(id), { baseUrl });
    expect(status.uri).toBe(id);
    expect(status.url).toBe(id);
    expect(statusEntity(entry(), { baseUrl }).url).toBeNull();
  });

  it("serializes a remote id for url, and keeps uri as received", () => {
    for (const [id, url] of [
      ["https://remote.example/a b", "https://remote.example/a%20b"],
      [" https://remote.example/x\n", "https://remote.example/x"],
      ["javascript:alert(1)", null],
    ]) {
      const status = statusEntity(
        {
          id: encodeSnowflake(1_753_000_000_002, 1),
          receivedAt: 1_753_000_000_002,
          objectType: null,
          relayedBy: null,
          activity: {
            id,
            type: "Announce",
            actor: "https://remote.example/users/booster",
            object: "https://origin.example/notes/unknown",
          },
        },
        { baseUrl },
      );
      expect(status.uri).toBe(id);
      expect(status.url).toBe(url);
    }
  });

  it("does not throw and produces safe empty content when object.content is a number", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_002, 1),
      receivedAt: 1_753_000_000_002,
      objectType: "Note",
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/3",
        type: "Create",
        actor: "https://remote.example/users/carol",
        object: {
          id: "https://remote.example/objects/3",
          type: "Note",
          content: 123,
        },
      },
    };
    expect(() => statusEntity(entry, { baseUrl })).not.toThrow();
    const status = statusEntity(entry, { baseUrl });
    expect(status.content).toBe("");
  });

  it("does not throw and produces safe empty content when object.content is a plain object", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_003, 1),
      receivedAt: 1_753_000_000_003,
      objectType: "Note",
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/4",
        type: "Create",
        actor: "https://remote.example/users/dave",
        object: {
          id: "https://remote.example/objects/4",
          type: "Note",
          content: { malicious: "<script>bad()</script>" },
        },
      },
    };
    expect(() => statusEntity(entry, { baseUrl })).not.toThrow();
    const status = statusEntity(entry, { baseUrl });
    expect(status.content).toBe("");
  });

  it("falls back to safe defaults when summary/sensitive are the wrong type", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_004, 1),
      receivedAt: 1_753_000_000_004,
      objectType: "Note",
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/5",
        type: "Create",
        actor: "https://remote.example/users/erin",
        object: {
          id: "https://remote.example/objects/5",
          type: "Note",
          content: "<p>hi</p>",
          summary: 123,
          sensitive: "yes",
        },
      },
    };
    const status = statusEntity(entry, { baseUrl });
    expect(status.spoiler_text).toBe("");
    expect(status.sensitive).toBe(false);
  });
});

describe("remote account id round trip", () => {
  it("encodes and decodes the actor IRI", () => {
    const iri = "https://remote.example/users/alice";
    const id = encodeRemoteAccountId(iri);
    expect(id.startsWith("r_")).toBe(true);
    expect(decodeRemoteAccountId(id)).toBe(iri);
  });

  it("synthesizes username/acct/url from the IRI shape", () => {
    const account = remoteAccountEntity("https://remote.example/users/alice");
    expect(account.username).toBe("alice");
    expect(account.acct).toBe("alice@remote.example");
    expect(account.url).toBe("https://remote.example/users/alice");
    expect(account.uri).toBe("https://remote.example/users/alice");
    expect(account.avatar).toBeTruthy();
  });

  it("round-trips a non-ASCII (RFC 3987 IRI) actor id without throwing", () => {
    const iri = "https://remote.example/users/日本";
    expect(() => encodeRemoteAccountId(iri)).not.toThrow();
    const id = encodeRemoteAccountId(iri);
    expect(id.startsWith("r_")).toBe(true);
    expect(decodeRemoteAccountId(id)).toBe(iri);
  });

  it("round-trips a mix of emoji and multi-byte scripts", () => {
    const iri = "https://remote.example/users/名前🎉café";
    const id = encodeRemoteAccountId(iri);
    expect(decodeRemoteAccountId(id)).toBe(iri);
  });
});

describe("statusEntity visibility, mentions and hashtags", () => {
  const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";
  const followers = "https://remote.example/users/alice/followers";
  const status = (object: Record<string, unknown>) =>
    statusEntity(
      {
        id: encodeSnowflake(1_753_000_000_020, 1),
        receivedAt: 1_753_000_000_020,
        objectType: "Note",
        relayedBy: null,
        activity: {
          id: "https://remote.example/activities/v1",
          type: "Create",
          actor: "https://remote.example/users/alice",
          object: { id: "https://remote.example/o/1", type: "Note", ...object },
        },
      },
      { baseUrl: "https://owner.example" },
    );

  it.each([
    ["public", { to: [PUBLIC], cc: [followers] }],
    ["public", { to: "as:Public" }],
    ["unlisted", { to: [followers], cc: [PUBLIC] }],
    ["private", { to: followers }],
    ["direct", { to: ["https://owner.example/users/owner"] }],
    ["direct", {}],
    ["direct", { to: 5, cc: { id: null } }],
  ])("answers %s for %j", (visibility, addressing) => {
    expect(status(addressing).visibility).toBe(visibility);
  });

  it("lists the accounts that a post mentions, each one once", () => {
    const { mentions } = status({
      tag: [
        { type: "Hashtag", href: "https://remote.example/t/x", name: "#x" },
        {
          type: "Mention",
          href: "https://a.example/users/bob",
          name: "@bob@a.example",
        },
        { type: "Mention", href: "https://a.example/users/bob" },
        { type: "Mention", href: "https://a.example/users/eve", name: "@eve" },
        {
          type: "Mention",
          href: "https://owner.example/users/owner",
          name: "@owner@owner.example",
        },
        { type: "Mention", href: "javascript:alert(1)", name: "@x@y.example" },
        { type: "Mention", href: 5 },
        null,
      ],
    });
    expect(mentions).toEqual([
      {
        id: encodeRemoteAccountId("https://a.example/users/bob"),
        username: "bob",
        acct: "bob@a.example",
        url: "https://a.example/users/bob",
      },
      {
        id: encodeRemoteAccountId("https://a.example/users/eve"),
        username: "eve",
        acct: "eve@a.example",
        url: "https://a.example/users/eve",
      },
      {
        id: "1",
        username: "owner",
        acct: "owner",
        url: "https://owner.example/users/owner",
      },
    ]);
  });

  it("lists the hashtags of a post, each one once", () => {
    const { tags } = status({
      tag: [
        { type: "Mention", href: "https://a.example/users/bob", name: "@bob" },
        {
          type: "Hashtag",
          href: "https://remote.example/tags/web",
          name: "#Web",
        },
        {
          type: "Hashtag",
          href: "https://remote.example/tags/web",
          name: "#web",
        },
        { type: "Hashtag", href: "http://remote.example/t/a1", name: "a1" },
      ],
    });
    expect(tags).toEqual([
      { name: "Web", url: "https://remote.example/tags/web" },
      { name: "a1", url: "http://remote.example/t/a1" },
    ]);
  });

  it("reads one hashtag that is not in a list", () => {
    const tag = { type: "Hashtag", href: "https://a.example/t/x", name: "#x" };
    expect(status({ tag }).tags).toEqual([
      { name: "x", url: "https://a.example/t/x" },
    ]);
  });

  it("gives an address to a hashtag without one, as in the owner's posts", () => {
    const tag = [
      { type: "Hashtag", name: "#Web" },
      { type: "Hashtag", name: "#日本", href: null },
      { type: "Hashtag", name: "#a/b?c" },
    ];
    expect(status({ tag }).tags).toEqual([
      { name: "Web", url: "https://owner.example/tags/Web" },
      {
        name: "日本",
        url: "https://owner.example/tags/%E6%97%A5%E6%9C%AC",
      },
      { name: "a/b?c", url: "https://owner.example/tags/a%2Fb%3Fc" },
    ]);
  });

  it.each([
    [undefined],
    [[]],
    ["#x"],
    [[null, 5, "#x"]],
    [[{ type: "Hashtag", href: "https://a.example/t/x" }]],
    [[{ type: "Hashtag", href: "https://a.example/t/x", name: 5 }]],
    [[{ type: "Hashtag", href: "https://a.example/t/x", name: "#" }]],
    [[{ type: "Hashtag", href: "https://a.example/t/x", name: "#two words" }]],
    [[{ type: "Hashtag", href: "javascript:alert(1)", name: "#x" }]],
    [[{ type: "Hashtag", href: 5, name: "#x" }]],
    [[{ type: "Hashtag", name: "#\ud800" }]],
    [[{ type: "Hashtag", name: "#.." }]],
  ])("answers no hashtag, and still the post, for %j", (tag) => {
    const post = status({ content: "<p>hi</p>", tag });
    expect(post.tags).toEqual([]);
    expect(post.content).toBe("<p>hi</p>");
  });

  it("gives the hashtags of a boosted post on the post, not on the boost", () => {
    const object = {
      id: "https://remote.example/o/1",
      type: "Note",
      tag: [{ type: "Hashtag", href: "https://a.example/t/x", name: "#x" }],
    };
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_021, 1),
      receivedAt: 1_753_000_000_021,
      objectType: "Note",
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/b1",
        type: "Announce",
        actor: "https://remote.example/users/alice",
        object: object.id,
      },
    };
    const boost = statusEntity(
      {
        ...entry,
        boost: {
          id: encodeSnowflake(1_753_000_000_020, 1),
          authorIri: "https://remote.example/users/bob",
          authorIsOwner: false,
          object,
        },
      },
      { baseUrl: "https://owner.example" },
    );
    const relayed = statusEntity(
      {
        ...entry,
        relayedBy: "https://group.example/groups/g",
        activity: { ...entry.activity, type: "Create", object },
      },
      { baseUrl: "https://owner.example" },
    );
    for (const shell of [boost, relayed]) {
      expect(shell.tags).toEqual([]);
      expect((shell.reblog as { tags: unknown }).tags).toEqual([
        { name: "x", url: "https://a.example/t/x" },
      ]);
    }
  });
});

describe("statusEntity quotes", () => {
  const baseUrl = "https://owner.example";
  const base: BackendEntry = {
    id: encodeSnowflake(1_753_000_000_010, 1),
    receivedAt: 1_753_000_000_010,
    objectType: "Note",
    relayedBy: null,
    activity: {
      id: "https://remote.example/activities/q1",
      type: "Create",
      actor: "https://remote.example/users/quoter",
      object: {
        id: "https://remote.example/objects/q1",
        type: "Note",
        content: "<p>look</p>",
      },
    },
  };

  it("renders quote: null when the post quotes nothing held", () => {
    expect(statusEntity(base, { baseUrl }).quote).toBeNull();
  });

  it("renders a hydrated quote as an accepted Quote with the quoted Status", () => {
    const quotedId = encodeSnowflake(1_753_000_000_009, 1);
    const status = statusEntity(
      {
        ...base,
        quote: {
          id: quotedId,
          authorIri: "https://remote.example/users/alice",
          authorIsOwner: false,
          object: {
            id: "https://remote.example/objects/original",
            type: "Note",
            content: "<p>the original</p>",
          },
        },
      },
      { baseUrl },
    );
    const quote = status.quote as {
      state: string;
      quoted_status: Record<string, unknown>;
    };
    expect(quote.state).toBe("accepted");
    expect(quote.quoted_status.id).toBe(quotedId);
    expect(quote.quoted_status.uri).toBe(
      "https://remote.example/objects/original",
    );
    expect(quote.quoted_status.content).toBe("<p>the original</p>");
    expect(quote.quoted_status.quote).toBeNull();
    expect((quote.quoted_status.account as { acct: string }).acct).toContain(
      "alice",
    );
  });

  it("keeps a group-relayed quote on the reblog, not the wrapper", () => {
    const status = statusEntity(
      {
        ...base,
        relayedBy: "https://group.example/groups/g",
        quote: {
          id: encodeSnowflake(1_753_000_000_007, 1),
          authorIri: "https://remote.example/users/alice",
          authorIsOwner: false,
          object: { id: "https://remote.example/objects/o", type: "Note" },
        },
      },
      { baseUrl },
    );
    expect(status.quote).toBeNull();
    const reblog = status.reblog as { quote: { state: string } | null };
    expect(reblog.quote?.state).toBe("accepted");
  });

  it("uses the owner account for a quoted owner post", () => {
    const ownerAccount = { id: "owner-id", acct: "owner" };
    const status = statusEntity(
      {
        ...base,
        quote: {
          id: encodeSnowflake(1_753_000_000_008, 1, 1),
          authorIri: `${baseUrl}/users/owner`,
          authorIsOwner: true,
          object: { id: `${baseUrl}/users/owner/outbox/1`, type: "Note" },
        },
      },
      { baseUrl, ownerAccount },
    );
    const quote = status.quote as { quoted_status: { account: unknown } };
    expect(quote.quoted_status.account).toBe(ownerAccount);
  });
});

describe("notificationEntity", () => {
  const baseUrl = "https://owner.example";

  it("maps a Like to a favourite notification", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_002, 1),
      receivedAt: 1_753_000_000_002,
      objectType: null,
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/3",
        type: "Like",
        actor: "https://remote.example/users/carol",
        object: `${baseUrl}/users/owner/outbox/1`,
      },
    };
    const notification = notificationEntity(entry, { baseUrl });
    expect(notification).not.toBeNull();
    expect(notification!.type).toBe("favourite");
    expect((notification!.account as { acct: string }).acct).toContain("carol");
  });

  it("has the key of its group, or one of its own", () => {
    const id = encodeSnowflake(1_753_000_000_002, 1);
    const entry: BackendEntry = {
      id,
      receivedAt: 1_753_000_000_002,
      objectType: null,
      relayedBy: null,
      activity: {
        type: "Follow",
        actor: "https://remote.example/users/carol",
        object: `${baseUrl}/users/owner`,
      },
    };
    expect(notificationEntity(entry, { baseUrl })).toMatchObject({
      id,
      group_key: `ungrouped-${id}`,
    });
    const grouped = { ...entry, groupKey: "follow-40578" };
    expect(notificationEntity(grouped, { baseUrl })).toMatchObject({
      group_key: "follow-40578",
    });
  });

  it("maps an EmojiReact to a favourite notification", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_003, 1),
      receivedAt: 1_753_000_000_003,
      objectType: null,
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/4",
        type: "EmojiReact",
        actor: "https://remote.example/users/carol",
        object: `${baseUrl}/users/owner/outbox/1`,
        content: "🔥",
      },
    };
    const notification = notificationEntity(entry, { baseUrl });
    expect(notification!.type).toBe("favourite");
  });

  it("maps an Announce to a reblog notification", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_003, 1),
      receivedAt: 1_753_000_000_003,
      objectType: null,
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/4",
        type: "Announce",
        actor: "https://remote.example/users/dave",
        object: `${baseUrl}/users/owner/outbox/1`,
      },
    };
    expect(notificationEntity(entry, { baseUrl })!.type).toBe("reblog");
  });

  it.each(["Like", "EmojiReact", "Announce"])(
    "gives a notification for a held post the post (%s)",
    (type) => {
      const post = `${baseUrl}/users/owner/outbox/1`;
      const entry: BackendEntry = {
        id: encodeSnowflake(1_753_000_000_003, 1),
        receivedAt: 1_753_000_000_003,
        objectType: null,
        relayedBy: null,
        activity: {
          type,
          actor: "https://remote.example/users/dave",
          object: post,
        },
      };
      // The backend does not hold it, or the owner deleted it.
      expect(notificationEntity(entry, { baseUrl })!.status).toBeNull();

      const ownerAccount = { id: "1", acct: "owner" };
      const notification = notificationEntity(
        {
          ...entry,
          boost: {
            id: encodeSnowflake(1_753_000_000_000, 1, 1),
            authorIri: `${baseUrl}/users/owner`,
            authorIsOwner: true,
            object: { id: post, type: "Note", content: "<p>mine</p>" },
          },
        },
        { baseUrl, ownerAccount },
      );
      expect(notification!.status).toMatchObject({
        id: encodeSnowflake(1_753_000_000_000, 1, 1),
        content: "<p>mine</p>",
        account: ownerAccount,
        reblog: null,
      });
      expect((notification!.account as { acct: string }).acct).toContain(
        "dave",
      );
    },
  );

  it("maps a reply Create into this actor's namespace to a mention notification", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_004, 1),
      receivedAt: 1_753_000_000_004,
      objectType: "Note",
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/5",
        type: "Create",
        actor: "https://remote.example/users/erin",
        object: {
          id: "https://remote.example/objects/5",
          type: "Note",
          content: "<p>reply</p>",
          inReplyTo: `${baseUrl}/users/owner/outbox/1`,
        },
      },
    };
    const notification = notificationEntity(entry, { baseUrl });
    expect(notification!.type).toBe("mention");
    expect(notification!.status).toBeTruthy();
  });

  it("returns null for a plain top-level Create with no reply target", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_005, 1),
      receivedAt: 1_753_000_000_005,
      objectType: "Note",
      relayedBy: null,
      activity: {
        type: "Create",
        actor: "https://remote.example/users/frank",
        object: { type: "Note", content: "<p>unrelated</p>" },
      },
    };
    expect(notificationEntity(entry, { baseUrl })).toBeNull();
  });

  // Regression tests for the Task 5 lesson: every field read off
  // entry.activity is attacker-controlled remote AS2 JSON and must be
  // individually type-guarded, never trusted as the "obviously right"
  // type. These cover the two guards specific to notificationEntity:
  // activity.object as a non-object, and activity.type as a non-string.

  it("does not throw when a Create's object is a bare IRI reference, not an embedded object", () => {
    // A realistic bare-IRI-Announce/reply-by-reference shape: some remote
    // implementations send `object` as a plain string IRI rather than an
    // embedded object, even on a Create. There is no `inReplyTo` to read
    // off a string, so this must fall through to null, not crash.
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_006, 1),
      receivedAt: 1_753_000_000_006,
      objectType: "Note",
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/6",
        type: "Create",
        actor: "https://remote.example/users/grace",
        object: "https://remote.example/objects/6",
      },
    };
    expect(() => notificationEntity(entry, { baseUrl })).not.toThrow();
    expect(notificationEntity(entry, { baseUrl })).toBeNull();
  });

  it("does not throw and returns null when activity.type is not a string", () => {
    const entry: BackendEntry = {
      id: encodeSnowflake(1_753_000_000_007, 1),
      receivedAt: 1_753_000_000_007,
      objectType: null,
      relayedBy: null,
      activity: {
        id: "https://remote.example/activities/7",
        type: 12345,
        actor: "https://remote.example/users/heidi",
        object: `${baseUrl}/users/owner/outbox/1`,
      },
    };
    expect(() => notificationEntity(entry, { baseUrl })).not.toThrow();
    expect(notificationEntity(entry, { baseUrl })).toBeNull();
  });
});

describe("remoteAccountEntity with a cached profile", () => {
  const actor = "https://remote.example/users/alice";

  it("shows the join date, counts, fields and account flags", () => {
    const account = remoteAccountEntity(actor, {
      actor,
      preferredUsername: "alice",
      published: "2022-04-26T00:00:00Z",
      locked: true,
      bot: true,
      fields: [
        {
          name: "Blog",
          value:
            '<a href="https://alice.example" onclick="x()">alice.example</a>',
        },
      ],
      counts: { followers: 12, following: 34, statuses: 56 },
    });
    expect(account).toMatchObject({
      created_at: "2022-04-26T00:00:00.000Z",
      locked: true,
      bot: true,
      group: false,
      followers_count: 12,
      following_count: 34,
      statuses_count: 56,
      fields: [
        {
          name: "Blog",
          value: '<a href="https://alice.example">alice.example</a>',
          verified_at: null,
        },
      ],
    });
  });

  it("shows a count that the actor does not publish as 0", () => {
    const account = remoteAccountEntity(actor, {
      actor,
      counts: { statuses: 5 },
    });
    expect(account.statuses_count).toBe(5);
    expect(account.followers_count).toBe(0);
  });

  it("shows when the backend first saw an account that has no join date", () => {
    const firstSeenAt = Date.parse("2026-12-01T10:00:00Z");
    const joined = (profile?: { published?: string; firstSeenAt?: number }) =>
      remoteAccountEntity(actor, profile && { actor, ...profile }).created_at;
    expect(joined({ firstSeenAt })).toBe("2026-12-01T10:00:00.000Z");
    expect(joined({ firstSeenAt, published: "soon" })).toBe(
      "2026-12-01T10:00:00.000Z",
    );
    expect(joined({ firstSeenAt, published: "2022-04-26T00:00:00Z" })).toBe(
      "2022-04-26T00:00:00.000Z",
    );
    // Never seen before: now, and not 1970.
    const before = Date.now();
    expect(Date.parse(joined() as string)).toBeGreaterThanOrEqual(before);
  });
});

describe("relationshipEntity", () => {
  it("builds a Relationship keyed by the reversible remote-account id", () => {
    const actor = "https://remote.example/users/alice";
    const entity = relationshipEntity(actor, { followedBy: true });
    expect(entity.id).toBe(encodeRemoteAccountId(actor));
    expect(entity.following).toBe(false);
    expect(entity.followed_by).toBe(true);
    expect(entity.requested).toBe(false);
    expect(entity.blocking).toBe(false);
  });

  it("reflects followedBy: false for a rejected request", () => {
    const actor = "https://remote.example/users/bob";
    const entity = relationshipEntity(actor, { followedBy: false });
    expect(entity.followed_by).toBe(false);
  });
});
