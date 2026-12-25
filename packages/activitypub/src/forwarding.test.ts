import { describe, expect, it } from "vitest";
import { AS2_NS, type ActivityObject, type JsonValue } from "./as2.js";
import { isForwardable } from "./forwarding.js";

const SELF = "https://owner.example/users/owner";
const PEER = "https://remote.example/users/bob";

const reply = (
  fields: Record<string, JsonValue> = {},
  context: JsonValue = AS2_NS,
): ActivityObject => ({
  "@context": context,
  id: "https://remote.example/activities/1",
  type: "Create",
  actor: PEER,
  to: [`${SELF}/followers`],
  object: { type: "Note", inReplyTo: `${SELF}/outbox/1/object` },
  ...fields,
});

describe("isForwardable", () => {
  it("lets a normal reply of another server go on", () => {
    // The context of a Mastodon reply, with its Linked Data signature.
    const mastodon: JsonValue = [
      AS2_NS,
      {
        ostatus: "http://ostatus.org#",
        atomUri: "ostatus:atomUri",
        conversation: "ostatus:conversation",
        sensitive: "as:sensitive",
        toot: "http://joinmastodon.org/ns#",
        votersCount: "toot:votersCount",
        focalPoint: { "@container": "@list", "@id": "toot:focalPoint" },
      },
      "https://w3id.org/security/v1",
    ];
    expect(isForwardable(reply(), SELF)).toBe(true);
    expect(
      isForwardable(
        reply({ signature: { type: "RsaSignature2017" } }, mastodon),
        SELF,
      ),
    ).toBe(true);
    expect(
      isForwardable(reply({}, [AS2_NS, { "@language": "und" }]), SELF),
    ).toBe(true);
    const { "@context": _context, ...bare } = reply();
    expect(isForwardable(bare as ActivityObject, SELF)).toBe(true);
  });

  it("stops one whose actor is not one address of another account", () => {
    for (const actor of [null, SELF, [PEER], { id: PEER, "@id": SELF }]) {
      expect(isForwardable(reply({ actor }), SELF)).toBe(false);
    }
  });

  it("stops one whose id is on another server", () => {
    for (const id of [`${SELF}/outbox/9`, "no address", null]) {
      expect(isForwardable(reply({ id }), SELF)).toBe(false);
    }
  });

  it("stops one with an unusual name at its top level", () => {
    for (const name of [
      "who",
      "Actor",
      "as:actor",
      "https://www.w3.org/ns/activitystreams#actor",
      "@reverse",
      "@graph",
    ]) {
      expect(isForwardable(reply({ [name]: SELF }), SELF)).toBe(false);
    }
  });

  it("stops one whose context changes the usual names", () => {
    const contexts: Record<string, JsonValue> = {
      "another term for the actor": [AS2_NS, { actor: "https://x.example/#a" }],
      "no actor": [AS2_NS, { actor: null }],
      "another term for the signature": [AS2_NS, { signature: "as:actor" }],
      "another vocabulary": [AS2_NS, { "@vocab": "https://x.example/#" }],
      "another prefix": [AS2_NS, { as: "https://x.example/#" }],
      "a context that applies to the type": [
        AS2_NS,
        { Create: { "@id": "as:Create", "@context": { actor: null } } },
      ],
      "another term for the type": [AS2_NS, { Create: "as:Delete" }],
      "another term for the type of the object": [AS2_NS, { Note: "as:Page" }],
      "an unusual language": [AS2_NS, { "@language": { actor: null } }],
      "an unknown document": [AS2_NS, "https://x.example/c"],
      "a reset": [AS2_NS, null],
      "a nested list": [[AS2_NS]],
    };
    for (const [what, context] of Object.entries(contexts)) {
      expect([what, isForwardable(reply({}, context), SELF)]).toEqual([
        what,
        false,
      ]);
    }
  });
});
