import { describe, expect, it } from "vitest";

import { encodeCbor } from "./cbor.js";
import { CID, DAG_CBOR_CODEC } from "./cid.js";
import { decodeMultikey, verifyData } from "./crypto.js";
import { isValidHandle } from "./identity.js";
import { buildMst, keyLayer } from "./mst.js";
import {
  cborToJson,
  jsonToCbor,
  recordToCbor,
  type JsonValue,
} from "./record.js";
import { isValidTid } from "./tid.js";
import { isValidNsid, isValidRecordKey, XrpcError } from "./xrpc.js";

/**
 * The published AT Protocol interop test files, copied (CC-0) from
 * https://github.com/bluesky-social/atproto-interop-tests at 056e5741:
 * `mst/key_heights.json`, `firehose/commit-proof-fixtures.json`,
 * the three lists in `data-model/`, `crypto/signature-fixtures.json` and the TID,
 * handle, record key and NSID lists in `syntax/`.
 *
 * Not here: `lexicon/`, because this package has no Lexicon schemas, and the
 * `syntax/` lists for the string formats that only a Lexicon asks for.
 */
const KEY_HEIGHTS = [
  { key: "", height: 0 },
  { key: "asdf", height: 0 },
  { key: "blue", height: 1 },
  { key: "2653ae71", height: 0 },
  { key: "88bfafc7", height: 2 },
  { key: "2a92d355", height: 4 },
  { key: "884976f5", height: 6 },
  { key: "app.bsky.feed.post/454397e440ec", height: 4 },
  { key: "app.bsky.feed.post/9adeb165882c", height: 8 },
];

const LEAF_VALUE =
  "bafyreie5cvv4h45feadgeuwhbcutmh6t2ceseocckahdoe6uat64zmz454";
const COMMITS = [
  {
    comment: "two deep split",
    keys: [
      "A0/374913",
      "B1/986427",
      "C0/451630",
      "E0/670489",
      "F1/085263",
      "G0/765327",
    ],
    adds: ["D2/269196"],
    dels: [],
    rootBeforeCommit:
      "bafyreicraprx2xwnico4tuqir3ozsxpz46qkcpox3obf5bagicqwurghpy",
    rootAfterCommit:
      "bafyreihvay6pazw3dfa47u5d2tn3rd6pa57sr37bo5bqyvjuqc73ib65my",
    blocksInProof: [
      "bafyreieazvzmba35p4phksumwfoklwe5o4ncmo7otud74idcyv4orrbzxi",
      "bafyreie4227qpa4vbtbpnsvuhp322b776vjuhxsidi5hxp2gawumr4m3de",
      "bafyreid44jgimksqqdratyste2moqu6zo4h6co2pknjppfoiplsqxtuxae",
      "bafyreiaerlvitye7fjjwodkshtbqqdsmfsdjtnlz4vs6y4trnddshsmd5a",
      "bafyreihvay6pazw3dfa47u5d2tn3rd6pa57sr37bo5bqyvjuqc73ib65my",
    ],
  },
  {
    comment: "two deep leafless split",
    keys: ["A0/374913", "B0/601692", "D0/952776", "E0/670489"],
    adds: ["C2/014073"],
    dels: [],
    rootBeforeCommit:
      "bafyreialm5sgf7pijawbschsjpdevid5rss5ip3d4n4w6cc4mhu53sfl4i",
    rootAfterCommit:
      "bafyreibxh4iztp5l2yshz3ectg2qjpeyprpw2gogao3pvceowpq3k3thya",
    blocksInProof: [
      "bafyreih7dxytqtcjv3cfia3fi3wxofeip62teqkpynnkxisxqwfchfb4bu",
      "bafyreiaqbymlnvpklmogx75gozjl3y73gva43jbgwcrqu2pp5g5ejou5vm",
      "bafyreicfh3st5ghtnoqyyvznjv4lhfnvl7qsndempx35i4tcmoxakqbgrm",
      "bafyreieyjrrai6igjceyxzkajrxgxz37da2eufb33anvesb4ev6yzztauu",
      "bafyreibxh4iztp5l2yshz3ectg2qjpeyprpw2gogao3pvceowpq3k3thya",
    ],
  },
  {
    comment: "add on edge with neighbor two layers down",
    keys: ["A0/374913", "B2/827649", "C0/451630"],
    adds: ["D2/269196"],
    dels: [],
    rootBeforeCommit:
      "bafyreigc6ay2qwfk7kuevvrczummpd64nknfo4yxpaooknfymzyb7u3ntq",
    rootAfterCommit:
      "bafyreign6kxoll35r5f2ske6hjx7vg56aw3jn6r5hcopgrepzafpvohr2a",
    blocksInProof: [
      "bafyreieazvzmba35p4phksumwfoklwe5o4ncmo7otud74idcyv4orrbzxi",
      "bafyreidicvcjgrpm5bmhm3ndh2ysqfhgzk4chwn3m4kuvwkenfusspb4uy",
      "bafyreign6kxoll35r5f2ske6hjx7vg56aw3jn6r5hcopgrepzafpvohr2a",
    ],
  },
  {
    comment: "merge and split in multi-op commit",
    keys: ["A0/374913", "B2/827649", "D2/269196", "E0/670489"],
    adds: ["C2/014073"],
    dels: ["B2/827649", "D2/269196"],
    rootBeforeCommit:
      "bafyreiceld4icym4qjmdcn3dfgtxt7t66hdgyhvigessgmkvb56dx6amgi",
    rootAfterCommit:
      "bafyreigkalika3taqauapfha556lo36zzcjoiifny5xeru6yis3nxw5ruq",
    blocksInProof: [
      "bafyreid44jgimksqqdratyste2moqu6zo4h6co2pknjppfoiplsqxtuxae",
      "bafyreihytu6onh476trave25zuo63ziebkeong2755sc5nmf55uzdawgt4",
      "bafyreigkalika3taqauapfha556lo36zzcjoiifny5xeru6yis3nxw5ruq",
      "bafyreidnnkrdkcaswbflgtdsxm7nzs7p5f2rdous6wrlupzstuwqu5pfgm",
      "bafyreia2kq243hqq3volwlzkbzzphoeqauk54sc5h7vgogq4ei5fjizxvy",
    ],
  },
  {
    comment: "complex multi-op commit",
    keys: [
      "B0/601692",
      "C2/014073",
      "D0/952776",
      "E2/819540",
      "F0/697858",
      "H0/131238",
    ],
    adds: ["A2/827942", "G2/611528"],
    dels: ["C2/014073"],
    rootBeforeCommit:
      "bafyreigr3plnts7dax6yokvinbhcqpyicdfgg6npvvyx6okc5jo55slfqi",
    rootAfterCommit:
      "bafyreiftrcrbhrwmi37u4egedlg56gk3jeh3tvmqvwgowoifuklfysyx54",
    blocksInProof: [
      "bafyreih62n3gjbzzvlicuggpfydyzrp3ssyx7hdgtltd3sct3ribm3u73e",
      "bafyreihrjhuoynjvgteuefin5vwnqmupyfzvmytdobpstqt3mbawgw5qhm",
      "bafyreibevzst4gzkxo263syohlmq3lpxdvpjhlpyqx2ay3moh43lifydca",
      "bafyreifsdd7dv2neal7zjhyrsvndkaocelqlpgfxwo4utoq2g77klih37e",
      "bafyreid2wwyroodj2lxx2obikac74q77lsn6vqkoetlqqwwnr3criwlcvy",
      "bafyreie55b224oljhykpsxdjq4ajn2ysksud7qm347s6kn2ei6a775faum",
      "bafyreiftrcrbhrwmi37u4egedlg56gk3jeh3tvmqvwgowoifuklfysyx54",
    ],
  },
  {
    comment: "split with earlier leaves on same layer",
    keys: [
      "app.bsky.feed.post/3lo3kqqljmfe2",
      "app.bsky.feed.post/3log4547dm6h2",
      "app.bsky.feed.post/3log45inogon2",
      "app.bsky.feed.post/3logaodrh74d2",
      "app.bsky.feed.post/3logteazog2n2",
      "app.bsky.feed.post/3lon5cqsbwrj2",
      "app.bsky.feed.repost/3l6sjhvqonco2",
    ],
    adds: ["app.bsky.feed.post/3lon5dzeaihj2"],
    dels: [],
    rootBeforeCommit:
      "bafyreigfcsro2up7qi7l3rxdpg7n6gjtteotkmgrrqztl5oy2tf4ncl4ji",
    rootAfterCommit:
      "bafyreig33hsjiplaixvmccy65n7rn3in5nsbtcittzx6k3w5wjfhk2sg3a",
    blocksInProof: [
      "bafyreig33hsjiplaixvmccy65n7rn3in5nsbtcittzx6k3w5wjfhk2sg3a",
      "bafyreih2rhjm3apcghihwfojv2em7noqkgt5qyjcnxux7do674m464oc3m",
      "bafyreiajhswkduap4zvqvfhth3skdgckmk2eb5gow7vv3gvj45f4fqwmxm",
    ],
  },
];

const DATA_MODEL: { json: JsonValue; cbor_base64: string; cid: string }[] = [
  {
    json: {
      string: "abc",
      unicode: "a~öñ©⽘☎𓋓😀👨‍👩‍👧‍👧",
      integer: 123,
      bool: true,
      null: null,
      array: ["abc", "def", "ghi"],
      object: {
        string: "abc",
        number: 123,
        bool: true,
        arr: ["abc", "def", "ghi"],
      },
    },
    cbor_base64:
      "p2Rib29s9WRudWxs9mVhcnJheYNjYWJjY2RlZmNnaGlmb2JqZWN0pGNhcnKDY2FiY2NkZWZjZ2hpZGJvb2z1Zm51bWJlchh7ZnN0cmluZ2NhYmNmc3RyaW5nY2FiY2dpbnRlZ2VyGHtndW5pY29kZXgvYX7DtsOxwqnivZjimI7wk4uT8J+YgPCfkajigI3wn5Gp4oCN8J+Rp+KAjfCfkac",
    cid: "bafyreiclp443lavogvhj3d2ob2cxbfuscni2k5jk7bebjzg7khl3esabwq",
  },
  {
    json: {
      a: {
        $link: "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
      },
      b: { $bytes: "nFERjvLLiw9qm45JrqH9QTzyC2Lu1Xb4ne6+sBrCzI0" },
      c: {
        $type: "blob",
        ref: {
          $link: "bafkreiccldh766hwcnuxnf2wh6jgzepf2nlu2lvcllt63eww5p6chi4ity",
        },
        mimeType: "image/jpeg",
        size: 10000,
      },
    },
    cbor_base64:
      "o2Fh2CpYJQABcRIgZQYqWloA/BbXPGlEI3zLwVscSnI0SJM2iR0JF0GiOdBhYlggnFERjvLLiw9qm45JrqH9QTzyC2Lu1Xb4ne6+sBrCzI1hY6RjcmVm2CpYJQABVRIgQljP/3j2E2l2l1Y/kmyR5dNXTS6iWuftktbr/COjiJ5kc2l6ZRknEGUkdHlwZWRibG9iaG1pbWVUeXBlamltYWdlL2pwZWc",
    cid: "bafyreihldkhcwijkde7gx4rpkkuw7pl6lbyu5gieunyc7ihactn5bkd2nm",
  },
  {
    json: {
      a: {
        b: [
          {
            d: [
              {
                $link:
                  "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
              },
              {
                $link:
                  "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
              },
            ],
            e: [
              { $bytes: "nFERjvLLiw9qm45JrqH9QTzyC2Lu1Xb4ne6+sBrCzI0" },
              { $bytes: "iE+sPoHobU9tSIqGI+309LLCcWQIRmEXwxcoDt19tas" },
            ],
          },
        ],
      },
    },
    cbor_base64:
      "oWFhoWFigaJhZILYKlglAAFxEiBlBipaWgD8Ftc8aUQjfMvBWxxKcjRIkzaJHQkXQaI50NgqWCUAAXESIGUGKlpaAPwW1zxpRCN8y8FbHEpyNEiTNokdCRdBojnQYWWCWCCcURGO8suLD2qbjkmuof1BPPILYu7Vdvid7r6wGsLMjVggiE+sPoHobU9tSIqGI+309LLCcWQIRmEXwxcoDt19tas",
    cid: "bafyreid3imdulnhgeytpf6uk7zahjvrsqlofkmm5b5ub2maw4kqus6jp4i",
  },
];

const DATA_MODEL_VALID: { note: string; json: JsonValue }[] = [
  {
    note: "trivial record",
    json: { rcrd: { $type: "com.example.blah", a: 123, b: "blah" } },
  },
  {
    note: "float, but integer-like",
    json: { rcrd: { $type: "com.example.blah", a: 123.0, b: "blah" } },
  },
  {
    note: "empty list and object",
    json: { rcrd: { $type: "com.example.blah", a: [], b: {} } },
  },
  { note: "list of nullable", json: { arr: [1, 2, null] } },
  {
    note: "list of lists",
    json: {
      arr: [
        [1, 2, 3],
        [4, 5, 6],
      ],
      arr2: [null, null, null],
    },
  },
];

const DATA_MODEL_INVALID: { note: string; json: JsonValue }[] = [
  { note: "top-level not an object", json: "blah" },
  {
    note: "float",
    json: { rcrd: { $type: "com.example.blah", a: 123.456, b: "blah" } },
  },
  {
    note: "record with $type null",
    json: { rcrd: { $type: null, a: 123, b: "blah" } },
  },
  {
    note: "record with $type wrong type",
    json: { rcrd: { $type: 123, a: 123, b: "blah" } },
  },
  {
    note: "record with empty $type string",
    json: { rcrd: { $type: "", a: 123, b: "blah" } },
  },
  {
    note: "blob with string size",
    json: {
      blb: {
        $type: "blob",
        ref: {
          $link: "bafkreiccldh766hwcnuxnf2wh6jgzepf2nlu2lvcllt63eww5p6chi4ity",
        },
        mimeType: "image/jpeg",
        size: "10000",
      },
    },
  },
  {
    note: "blob with missing key",
    json: { blb: { $type: "blob", mimeType: "image/jpeg", size: 10000 } },
  },
  { note: "bytes with wrong field type", json: { lnk: { $bytes: [1, 2, 3] } } },
  {
    note: "bytes with extra fields",
    json: {
      lnk: {
        $bytes: "nFERjvLLiw9qm45JrqH9QTzyC2Lu1Xb4ne6+sBrCzI0",
        other: "blah",
      },
    },
  },
  { note: "link with wrong field type", json: { lnk: { $link: 1234 } } },
  { note: "link with bogus CID", json: { lnk: { $link: "." } } },
  {
    note: "link with extra fields",
    json: {
      lnk: {
        $link: "bafkreiccldh766hwcnuxnf2wh6jgzepf2nlu2lvcllt63eww5p6chi4ity",
        other: "blah",
      },
    },
  },
];

const SIGNED_MESSAGE = "oWVoZWxsb2V3b3JsZA";
const SIGNATURES = [
  {
    comment: "valid P-256 key and signature, with low-S signature",
    algorithm: "ES256",
    publicKeyDid: "did:key:zDnaembgSGUhZULN2Caob4HLJPaxBh92N7rtH21TErzqf8HQo",
    signatureBase64:
      "2vZNsG3UKvvO/CDlrdvyZRISOFylinBh0Jupc6KcWoJWExHptCfduPleDbG3rko3YZnn9Lw0IjpixVmexJDegg",
    validSignature: true,
  },
  {
    comment: "valid K-256 key and signature, with low-S signature",
    algorithm: "ES256K",
    publicKeyDid: "did:key:zQ3shqwJEJyMBsBXCWyCBpUBMqxcon9oHB7mCvx4sSpMdLJwc",
    signatureBase64:
      "5WpdIuEUUfVUYaozsi8G0B3cWO09cgZbIIwg1t2YKdUn/FEznOndsz/qgiYb89zwxYCbB71f7yQK5Lr7NasfoA",
    validSignature: true,
  },
  {
    comment:
      "P-256 key and signature, with non-low-S signature which is invalid in atproto",
    algorithm: "ES256",
    publicKeyDid: "did:key:zDnaembgSGUhZULN2Caob4HLJPaxBh92N7rtH21TErzqf8HQo",
    signatureBase64:
      "2vZNsG3UKvvO/CDlrdvyZRISOFylinBh0Jupc6KcWoKp7O4VS9giSAah8k5IUbXIW00SuOrjfEqQ9HEkN9JGzw",
    validSignature: false,
  },
  {
    comment:
      "K-256 key and signature, with non-low-S signature which is invalid in atproto",
    algorithm: "ES256K",
    publicKeyDid: "did:key:zQ3shqwJEJyMBsBXCWyCBpUBMqxcon9oHB7mCvx4sSpMdLJwc",
    signatureBase64:
      "5WpdIuEUUfVUYaozsi8G0B3cWO09cgZbIIwg1t2YKdXYA67MYxYiTMAVfdnkDCMN9S5B3vHosRe07aORmoshoQ",
    validSignature: false,
  },
  {
    comment:
      "P-256 key and signature, with DER-encoded signature which is invalid in atproto",
    algorithm: "ES256",
    publicKeyDid: "did:key:zDnaeT6hL2RnTdUhAPLij1QBkhYZnmuKyM7puQLW1tkF4Zkt8",
    signatureBase64:
      "MEQCIFxYelWJ9lNcAVt+jK0y/T+DC/X4ohFZ+m8f9SEItkY1AiACX7eXz5sgtaRrz/SdPR8kprnbHMQVde0T2R8yOTBweA",
    validSignature: false,
  },
  {
    comment:
      "K-256 key and signature, with DER-encoded signature which is invalid in atproto",
    algorithm: "ES256K",
    publicKeyDid: "did:key:zQ3shnriYMXc8wvkbJqfNWh5GXn2bVAeqTC92YuNbek4npqGF",
    signatureBase64:
      "MEUCIQCWumUqJqOCqInXF7AzhIRg2MhwRz2rWZcOEsOjPmNItgIgXJH7RnqfYY6M0eg33wU0sFYDlprwdOcpRn78Sz5ePgk",
    validSignature: false,
  },
];

const SYNTAX = [
  {
    name: "TID",
    check: isValidTid,
    valid: ["3jzfcijpj2z2a", "7777777777777", "3zzzzzzzzzzzz", "2222222222222"],
    invalid: [
      "3jzfcijpj2z21",
      "0000000000000",
      "3JZFCIJPJ2Z2A",
      "3jzfcijpj2z2aa",
      "3jzfcijpj2z2",
      "222",
      "3jzf-cij-pj2z-2a",
      "zzzzzzzzzzzzz",
      "kjzfcijpj2z2a",
    ],
  },
  {
    name: "handle",
    check: isValidHandle,
    valid: [
      "A.ISI.EDU",
      "XX.LCS.MIT.EDU",
      "SRI-NIC.ARPA",
      "john.test",
      "jan.test",
      "a234567890123456789.test",
      "john2.test",
      "john-john.test",
      "john.bsky.app",
      "jo.hn",
      "a.co",
      "a.org",
      "joh.n",
      "j0.h0",
      "jaymome-johnber123456.test",
      "jay.mome-johnber123456.test",
      "john.test.bsky.app",
      "shoooort.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.test",
      "short.ooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooo.test",
      "john.t",
      "laptop.local",
      "laptop.arpa",
      "xn--ls8h.test",
      "xn--bcher-kva.tld",
      "xn--3jk.com",
      "xn--w3d.com",
      "xn--vqb.com",
      "xn--ppd.com",
      "xn--cs9a.com",
      "xn--8r9a.com",
      "xn--cfd.com",
      "xn--5jk.com",
      "xn--2lb.com",
      "expyuzz4wqqyqhjn.onion",
      "friend.expyuzz4wqqyqhjn.onion",
      "g2zyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion",
      "friend.g2zyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion",
      "friend.g2zyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion",
      "2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion",
      "friend.2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.onion",
      "12345.test",
      "8.cn",
      "4chan.org",
      "4chan.o-g",
      "blah.4chan.org",
      "thing.a01",
      "120.0.0.1.com",
      "0john.test",
      "9sta--ck.com",
      "99stack.com",
      "0ohn.test",
      "john.t--t",
      "thing.0aa.thing",
      "stack.com",
      "sta-ck.com",
      "sta---ck.com",
      "sta--ck9.com",
      "stack99.com",
      "sta99ck.com",
      "google.com.uk",
      "google.co.in",
      "google.com",
      "maselkowski.pl",
      "m.maselkowski.pl",
      "xn--masekowski-d0b.pl",
      "xn--fiqa61au8b7zsevnm8ak20mc4a87e.xn--fiqs8s",
      "xn--stackoverflow.com",
      "stackoverflow.xn--com",
      "stackoverflow.co.uk",
      "xn--masekowski-d0b.pl",
      "xn--fiqa61au8b7zsevnm8ak20mc4a87e.xn--fiqs8s",
    ],
    invalid: [
      "did:thing.test",
      "did:thing",
      "john-.test",
      "john.0",
      "john.-",
      "xn--bcher-.tld",
      "john..test",
      "jo_hn.test",
      "-john.test",
      ".john.test",
      "jo!hn.test",
      "jo%hn.test",
      "jo&hn.test",
      "jo@hn.test",
      "jo*hn.test",
      "jo|hn.test",
      "jo:hn.test",
      "jo/hn.test",
      "john💩.test",
      "bücher.test",
      "john .test",
      "john.test.",
      "john",
      "john.",
      ".john",
      "john.test.",
      ".john.test",
      " john.test",
      "john.test ",
      "joh-.test",
      "john.-est",
      "john.tes-",
      "shoooort.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.loooooooooooooooooooooooooong.test",
      "short.oooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooo.test",
      "org",
      "ai",
      "gg",
      "io",
      "cn.8",
      "thing.0aa",
      "thing.0aa",
      "127.0.0.1",
      "192.168.0.142",
      "fe80::7325:8a97:c100:94b",
      "2600:3c03::f03c:9100:feb0:af1f",
      "-notvalid.at-all",
      "-thing.com",
      "www.masełkowski.pl.com",
    ],
  },
  {
    name: "record key",
    check: isValidRecordKey,
    valid: [
      "self",
      "example.com",
      "~1.2-3_",
      "dHJ1ZQ",
      "_",
      "literal:self",
      "pre:fix",
      ":",
      "-",
      "_",
      "~",
      "...",
      "self.",
      "lang:",
      ":lang",
      "oooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooo",
    ],
    invalid: [
      "alpha/beta",
      ".",
      "..",
      "#extra",
      "@handle",
      "any space",
      "any+space",
      "number[3]",
      "number(3)",
      '"quote"',
      "dHJ1ZQ==",
      "ooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooo",
    ],
  },
  {
    name: "NSID",
    check: isValidNsid,
    valid: [
      "com.ooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooo.foo",
      "com.example.ooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooo",
      "com.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.foo",
      "com.example.fooBar",
      "com.example.fooBarV2",
      "net.users.bob.ping",
      "a.b.c",
      "m.xn--masekowski-d0b.pl",
      "one.two.three",
      "one.two.three.four-and.FiVe",
      "one.2.three",
      "a-0.b-1.c",
      "a0.b1.cc",
      "cn.8.lex.stuff",
      "test.12345.record",
      "a01.thing.record",
      "a.0.c",
      "xn--fiqs8s.xn--fiqa61au8b7zsevnm8ak20mc4a87e.record.two",
      "a0.b1.c3",
      "com.example.f00",
      "onion.expyuzz4wqqyqhjn.spec.getThing",
      "onion.g2zyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.lex.deleteThing",
      "org.4chan.lex.getThing",
      "cn.8.lex.stuff",
      "onion.2gzyxa5ihm7nsggfxnu52rck2vv4rvmdlkiu3zzui5du4xyclen53wid.lex.deleteThing",
    ],
    invalid: [
      "com.oooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooo.foo",
      "com.example.oooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooo",
      "com.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.middle.foo",
      "com.example.foo.*",
      "com.example.foo.blah*",
      "com.example.foo.*blah",
      "com.exa💩ple.thing",
      "a-0.b-1.c-3",
      "a-0.b-1.c-o",
      "1.0.0.127.record",
      "0two.example.foo",
      "example.com",
      "com.example",
      "a.",
      ".one.two.three",
      "one.two.three ",
      "one.two..three",
      "one .two.three",
      " one.two.three",
      "com.exa💩ple.thing",
      "com.atproto.feed.p@st",
      "com.atproto.feed.p_st",
      "com.atproto.feed.p*st",
      "com.atproto.feed.po#t",
      "com.atproto.feed.p!ot",
      "com.example-.foo",
      "com.example.fooBar.2",
    ],
  },
];

function base64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
}

/** The test files leave the padding out. */
function unpadded(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "");
}

describe("atproto interop: MST", () => {
  for (const { key, height } of KEY_HEIGHTS) {
    it(`puts ${JSON.stringify(key)} on layer ${height}`, async () => {
      expect(await keyLayer(key)).toBe(height);
    });
  }

  for (const commit of COMMITS) {
    it(`computes the roots of "${commit.comment}"`, async () => {
      const value = CID.parse(LEAF_VALUE);
      const build = (keys: string[]) =>
        buildMst(keys.map((key) => ({ key, value })));
      const dels = new Set<string>(commit.dels);

      const before = await build(commit.keys);
      expect(before.root.toString()).toBe(commit.rootBeforeCommit);

      const after = await build([
        ...commit.keys.filter((key) => !dels.has(key)),
        ...commit.adds,
      ]);
      expect(after.root.toString()).toBe(commit.rootAfterCommit);
      expect([...after.blocks.keys()]).toEqual(
        expect.arrayContaining(commit.blocksInProof),
      );
    });
  }
});

describe("atproto interop: data model", () => {
  for (const [index, fixture] of DATA_MODEL.entries()) {
    it(`encodes fixture ${index + 1} to the published bytes and CID`, async () => {
      const value = jsonToCbor(fixture.json);
      const bytes = encodeCbor(value);
      expect(unpadded(bytes)).toBe(fixture.cbor_base64);
      const cid = await CID.create(DAG_CBOR_CODEC, bytes);
      expect(cid.toString()).toBe(fixture.cid);
      // Back to JSON and again to the same bytes.
      expect(encodeCbor(jsonToCbor(cborToJson(value)))).toEqual(bytes);
    });
  }

  for (const { note, json } of DATA_MODEL_VALID) {
    it(`accepts: ${note}`, () => {
      expect(cborToJson(jsonToCbor(json))).toEqual(json);
    });
  }

  // The whole file, as a record of the collection it would arrive for.
  for (const { note, json } of DATA_MODEL_INVALID) {
    it(`refuses with a 400: ${note}`, () => {
      let error: unknown;
      try {
        recordToCbor("com.example.blah", json);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(XrpcError);
      expect(error).toMatchObject({ status: 400, errorName: "InvalidRequest" });
    });
  }
});

describe("atproto interop: signatures", () => {
  for (const fixture of SIGNATURES) {
    it(`${fixture.validSignature ? "accepts" : "refuses"}: ${fixture.comment}`, async () => {
      const { publicKeyRaw, curve } = decodeMultikey(
        fixture.publicKeyDid.replace("did:key:", ""),
      );
      expect(curve).toBe(fixture.algorithm === "ES256" ? "p256" : "secp256k1");
      expect(
        await verifyData(
          publicKeyRaw,
          base64(SIGNED_MESSAGE),
          base64(fixture.signatureBase64),
          curve,
        ),
      ).toBe(fixture.validSignature);
    });
  }
});

describe("atproto interop: syntax", () => {
  for (const { name, check, valid, invalid } of SYNTAX) {
    it(`accepts each valid ${name}`, () => {
      expect(valid.filter((value) => !check(value))).toEqual([]);
    });
    it(`refuses each invalid ${name}`, () => {
      expect(invalid.filter(check)).toEqual([]);
    });
  }
});
