import { describe, expect, it } from "vitest";

import {
  verifyProof,
  type JsonObject,
  type VerificationMethod,
} from "./data-integrity.js";

/**
 * The published W3C test vectors for the two JCS cryptosuites, copied from
 * `TestVectors/` in https://github.com/w3c/vc-di-eddsa (07cb4c56) and
 * https://github.com/w3c/vc-di-ecdsa (ffa5f74f). All three sign this same
 * document with the same proof options; only the key and signature differ. The
 * keys are published as a Multikey, inside a `did:key`.
 */
const DOCUMENT: JsonObject = {
  "@context": [
    "https://www.w3.org/ns/credentials/v2",
    "https://www.w3.org/ns/credentials/examples/v2",
  ],
  id: "urn:uuid:58172aac-d8ba-11ed-83dd-0b3aef56cc33",
  type: ["VerifiableCredential", "AlumniCredential"],
  name: "Alumni Credential",
  description: "A minimum viable example of an Alumni Credential.",
  issuer: "https://vc.example/issuers/5678",
  validFrom: "2023-01-01T00:00:00Z",
  credentialSubject: {
    id: "did:example:abcdefgh",
    alumniOf: "The School of Examples",
  },
};
const PROOF_OPTIONS: JsonObject = {
  type: "DataIntegrityProof",
  created: "2023-02-24T23:36:38Z",
  proofPurpose: "assertionMethod",
  "@context": [
    "https://www.w3.org/ns/credentials/v2",
    "https://www.w3.org/ns/credentials/examples/v2",
  ],
};
const VECTORS = [
  {
    keyType: "Ed25519",
    cryptosuite: "eddsa-jcs-2022",
    publicKeyMultibase: "z6MkrJVnaZkeFzdQyMZu1cgjg7k1pZZ6pvBQ7XJPt4swbTQ2",
    proofValue:
      "z2HnFSSPPBzR36zdDgK8PbEHeXbR56YF24jwMpt3R1eHXQzJDMWS93FCzpvJpwTWd3GAVFuUfjoJdcnTMuVor51aX",
  },
  {
    keyType: "P-256",
    cryptosuite: "ecdsa-jcs-2019",
    publicKeyMultibase: "zDnaepBuvsQ8cpsWrVKw8fbpGpvPeNSjVPTWoq6cRqaYzBKVP",
    proofValue:
      "z5ptCet75SaEgzG4v4zJhbJtfNi74Wv7Fq15hhKouJQQjEPQvPZKaYxcMXAMLPQS2FXrkCWokNJkFVkwxNzZfD5oT",
  },
  {
    keyType: "P-384",
    cryptosuite: "ecdsa-jcs-2019",
    publicKeyMultibase:
      "z82LkuBieyGShVBhvtE2zoiD6Kma4tJGFtkAhxR5pfkp5QPw4LutoYWhvQCnGjdVn14kujQ",
    proofValue:
      "zq3EuTeLiGurmB2JR5oL8oWEsT7u2tba4HT1oZbiMYWc5qzsoW2kLYcBcF4HM5vCpJyTkceULKrVXuJQkXeN5seL4uXrFNFRMm53GWy1Yrto8rTWxZi9DkNeWP7yUPs7ELAm",
  },
];

function secured(vector: (typeof VECTORS)[number]): {
  document: JsonObject;
  method: VerificationMethod;
  controller: string;
} {
  const controller = `did:key:${vector.publicKeyMultibase}`;
  const id = `${controller}#${vector.publicKeyMultibase}`;
  return {
    document: {
      ...DOCUMENT,
      proof: {
        ...PROOF_OPTIONS,
        cryptosuite: vector.cryptosuite,
        verificationMethod: id,
        proofValue: vector.proofValue,
      },
    },
    method: {
      id,
      type: "Multikey",
      controller,
      publicKeyMultibase: vector.publicKeyMultibase,
    },
    controller,
  };
}

describe("W3C Data Integrity test vectors (JCS)", () => {
  for (const vector of VECTORS) {
    it(`verifies the ${vector.cryptosuite} ${vector.keyType} vector`, async () => {
      const { document, method, controller } = secured(vector);
      const result = await verifyProof(document, {
        resolveVerificationMethod: () => method,
        // The issuer in the vectors is not the owner of the `did:key`.
        expectedController: controller,
      });
      expect(result).toEqual({ verified: true, errors: [] });
    });

    it(`refuses the ${vector.keyType} vector after a change`, async () => {
      const { document, method, controller } = secured(vector);
      const result = await verifyProof(
        { ...document, name: "Changed" },
        {
          resolveVerificationMethod: () => method,
          expectedController: controller,
        },
      );
      expect(result.verified).toBe(false);
    });
  }
});
