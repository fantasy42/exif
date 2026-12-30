import {encode as cborEncode} from 'cborg';
import {describe, expect, test} from 'vite-plus/test';

import {decodeCbor} from '../../src/codecs/cbor/index.ts';
import {
  decodeDerOid,
  formatDerName,
  parseDer,
} from '../../src/codecs/der/index.ts';
import {
  coseAlgorithmName,
  coseCertificates,
  findJumbfDescription,
  jumbfUuidName,
  parseCoseSign,
  parseCoseSign1,
  parseJumbf,
} from '../../src/codecs/jumbf/index.ts';
import {parseX509Certificate} from '../../src/codecs/x509/index.ts';
import {DEFAULT_LIMITS} from '../../src/core/primitives/limits.ts';

const encoder = new TextEncoder();

function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    output.set(part, cursor);
    cursor += part.length;
  }
  return output;
}

function der(tag: number, content: Uint8Array): Uint8Array {
  let header: Uint8Array;
  if (content.length < 128) {
    header = Uint8Array.of(tag, content.length);
  } else {
    const bytes: Array<number> = [];
    let length = content.length;
    while (length > 0) {
      bytes.unshift(length & 0xff);
      length >>>= 8;
    }
    header = Uint8Array.of(tag, 0x80 | bytes.length, ...bytes);
  }
  return concat([header, content]);
}

function oidContent(dotted: string): Uint8Array {
  const arcs = dotted.split('.').map(Number);
  const bytes: Array<number> = [arcs[0]! * 40 + arcs[1]!];
  for (const arc of arcs.slice(2)) {
    const groups: Array<number> = [];
    let value = arc;
    do {
      groups.unshift(value & 0x7f);
      value = Math.floor(value / 128);
    } while (value > 0);
    for (let index = 0; index < groups.length - 1; index += 1) {
      groups[index]! |= 0x80;
    }
    bytes.push(...groups);
  }
  return Uint8Array.from(bytes);
}

const empty = new Uint8Array();
const oid = (dotted: string): Uint8Array => der(0x06, oidContent(dotted));
const seq = (...parts: Array<Uint8Array>): Uint8Array =>
  der(0x30, concat(parts));
const set = (...parts: Array<Uint8Array>): Uint8Array =>
  der(0x31, concat(parts));
const utf8 = (value: string): Uint8Array => der(0x0c, encoder.encode(value));
const utcTime = (value: string): Uint8Array => der(0x17, encoder.encode(value));
const integer = (...content: Array<number>): Uint8Array =>
  der(0x02, Uint8Array.from(content));

function algorithmId(): Uint8Array {
  return seq(oid('1.2.840.113549.1.1.1'), der(0x05, empty));
}

function name(commonName: string): Uint8Array {
  return seq(set(seq(oid('2.5.4.3'), utf8(commonName))));
}

function testCertificate(): Uint8Array {
  const san = seq(
    der(0x82, encoder.encode('example.com')),
    der(0x87, Uint8Array.of(127, 0, 0, 1))
  );
  const extension = seq(oid('2.5.29.17'), der(0x04, san));
  const extensions = der(0xa3, seq(extension));
  const spki = seq(
    algorithmId(),
    der(0x03, concat([Uint8Array.of(0), new Uint8Array(32).fill(0x5a)]))
  );
  const tbs = seq(
    integer(1, 2, 3),
    algorithmId(),
    name('Test CA'),
    seq(utcTime('240101000000Z'), utcTime('250101000000Z')),
    name('Test Signer'),
    spki,
    extensions
  );
  return seq(
    tbs,
    algorithmId(),
    der(0x03, concat([Uint8Array.of(0), new Uint8Array(64).fill(0x33)]))
  );
}

const generalizedTime = (value: string): Uint8Array =>
  der(0x18, encoder.encode(value));

function certificateWithTbs(
  tbsParts: Array<Uint8Array>,
  signatureAlgorithm: Uint8Array = algorithmId()
): Uint8Array {
  return seq(
    seq(...tbsParts),
    signatureAlgorithm,
    der(0x03, concat([Uint8Array.of(0), new Uint8Array(64).fill(0x33)]))
  );
}

function validTbsParts(): Array<Uint8Array> {
  return [
    integer(1, 2, 3),
    algorithmId(),
    name('Test CA'),
    seq(utcTime('240101000000Z'), utcTime('250101000000Z')),
    name('Test Signer'),
    seq(
      algorithmId(),
      der(0x03, concat([Uint8Array.of(0), new Uint8Array(32).fill(0x5a)]))
    ),
  ];
}

function validityCertificate(
  notBefore: Uint8Array,
  notAfter: Uint8Array
): Uint8Array {
  const parts = validTbsParts();
  parts[3] = seq(notBefore, notAfter);
  return certificateWithTbs(parts);
}

function jumbfBox(
  type: string,
  payload: Uint8Array,
  extended = false
): Uint8Array {
  const headerLength = extended ? 16 : 8;
  const box = new Uint8Array(headerLength + payload.length);
  const view = new DataView(box.buffer);
  if (extended) {
    view.setUint32(0, 1, false);
    view.setBigUint64(8, BigInt(headerLength + payload.length), false);
  } else {
    view.setUint32(0, headerLength + payload.length, false);
  }
  for (let index = 0; index < 4; index += 1) {
    box[4 + index] = type.charCodeAt(index);
  }
  box.set(payload, headerLength);
  return box;
}

function uuidBytes(hex: string): Uint8Array {
  const clean = hex.replaceAll('-', '');
  return Uint8Array.from({length: 16}, (_, index) =>
    Number.parseInt(clean.slice(index * 2, index * 2 + 2), 16)
  );
}

function descriptionBox(uuid: string, label: string, id: number): Uint8Array {
  const labelBytes = encoder.encode(`${label}\0`);
  const payload = new Uint8Array(16 + 1 + labelBytes.length + 4);
  payload.set(uuidBytes(uuid), 0);
  payload[16] = 0x06;
  payload.set(labelBytes, 17);
  new DataView(payload.buffer).setUint32(17 + labelBytes.length, id, false);
  return jumbfBox('jumd', payload);
}

describe('CBOR, JUMBF and COSE', () => {
  test('decodes definite and indefinite CBOR lengths and preserves map keys as Map', () => {
    const map = decodeCbor(new Uint8Array([0xa1, 0x01, 0x02]));
    expect(map).toEqual({ok: true, value: new Map([[1, 2]])});
    expect(decodeCbor(new Uint8Array([0x9f, 0x01, 0x02, 0xff]))).toEqual({
      ok: true,
      value: [1, 2],
    });
    expect(decodeCbor(new Uint8Array([0xbf, 0x01, 0x02, 0xff]))).toEqual({
      ok: true,
      value: new Map([[1, 2]]),
    });
    expect(
      decodeCbor(Uint8Array.of(0x5f, 0x41, 0x61, 0x42, 0x62, 0x63, 0xff))
    ).toEqual({ok: true, value: Uint8Array.of(0x61, 0x62, 0x63)});
    expect(
      decodeCbor(Uint8Array.of(0x7f, 0x61, 0x61, 0x62, 0x62, 0x63, 0xff))
    ).toEqual({ok: true, value: 'abc'});
    expect(decodeCbor(new Uint8Array([0xa2, 0x01, 0x02, 0x01, 0x03])).ok).toBe(
      false
    );
    expect(decodeCbor(new Uint8Array([0x82, 0x01])).ok).toBe(false);
  });

  test('keeps CBOR tags and unassigned simple values losslessly', () => {
    expect(decodeCbor(Uint8Array.of(0xc0, 0x61, 0x61))).toEqual({
      ok: true,
      value: {kind: 'tag', tag: 0n, content: 'a'},
    });
    expect(decodeCbor(Uint8Array.of(0xc2, 0x42, 0x01, 0x00))).toEqual({
      ok: true,
      value: {kind: 'tag', tag: 2n, content: Uint8Array.of(1, 0)},
    });
    expect(decodeCbor(Uint8Array.of(0xa1, 0x00, 0xc0, 0x61, 0x61))).toEqual({
      ok: true,
      value: new Map([[0, {kind: 'tag', tag: 0n, content: 'a'}]]),
    });
    expect(decodeCbor(Uint8Array.of(0xf0))).toEqual({
      ok: true,
      value: {kind: 'simple', value: 16},
    });
    expect(decodeCbor(Uint8Array.of(0xf8, 0xff))).toEqual({
      ok: true,
      value: {kind: 'simple', value: 255},
    });
  });

  test('bounds CBOR depth before decoding and enforces cumulative limits', () => {
    const threeDeep = Uint8Array.of(0x81, 0x81, 0x81, 0x00);
    const limitedDepth = decodeCbor(threeDeep, {
      ...DEFAULT_LIMITS,
      maxTreeDepth: 2,
    });
    expect(limitedDepth.ok).toBe(false);
    if (!limitedDepth.ok) {
      expect(limitedDepth.error.code).toBe('LIMIT_EXCEEDED');
    }
    expect(decodeCbor(threeDeep, {...DEFAULT_LIMITS, maxTreeDepth: 3}).ok).toBe(
      true
    );

    const deeplyNested = new Uint8Array(100_001);
    deeplyNested.fill(0x81);
    deeplyNested[deeplyNested.length - 1] = 0;
    const depthLimited = decodeCbor(deeplyNested);
    expect(depthLimited.ok).toBe(false);
    if (!depthLimited.ok) {
      expect(depthLimited.error.code).toBe('LIMIT_EXCEEDED');
    }

    const collectionLimited = decodeCbor(cborEncode([1, 2, 3]), {
      ...DEFAULT_LIMITS,
      maxCollectionItems: 2,
    });
    expect(collectionLimited.ok).toBe(false);
    if (!collectionLimited.ok) {
      expect(collectionLimited.error.code).toBe('LIMIT_EXCEEDED');
    }

    const cumulativeStrings = decodeCbor(cborEncode(['abcd', 'efgh']), {
      ...DEFAULT_LIMITS,
      maxStringCodeUnits: 5,
    });
    expect(cumulativeStrings.ok).toBe(false);
    if (!cumulativeStrings.ok) {
      expect(cumulativeStrings.error.code).toBe('LIMIT_EXCEEDED');
    }
    expect(
      decodeCbor(cborEncode(['abcd', 'efgh']), {
        ...DEFAULT_LIMITS,
        maxStringCodeUnits: 8,
      }).ok
    ).toBe(true);

    const cumulativeBytes = decodeCbor(
      cborEncode([Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5, 6)]),
      {...DEFAULT_LIMITS, maxDecodedMetadataBytes: 5}
    );
    expect(cumulativeBytes.ok).toBe(false);
    if (!cumulativeBytes.ok) {
      expect(cumulativeBytes.error.code).toBe('LIMIT_EXCEEDED');
    }
    const singleBytes = decodeCbor(cborEncode(Uint8Array.of(1, 2, 3, 4)), {
      ...DEFAULT_LIMITS,
      maxSingleDecodedValueBytes: 3,
    });
    expect(singleBytes.ok).toBe(false);
    if (!singleBytes.ok) {
      expect(singleBytes.error.code).toBe('LIMIT_EXCEEDED');
    }
    const inputLimited = decodeCbor(Uint8Array.of(0x00, 0x01), {
      ...DEFAULT_LIMITS,
      maxInputBytes: 1,
    });
    expect(inputLimited.ok).toBe(false);
    if (!inputLimited.ok) {
      expect(inputLimited.error.code).toBe('LIMIT_EXCEEDED');
    }
  });

  test('parses a C2PA-labelled JUMBF superbox and 64-bit lengths', () => {
    const description = descriptionBox(
      '63327061-0011-0010-8000-00aa00389b71',
      'c2pa',
      7
    );
    const content = jumbfBox('json', encoder.encode('{}'));
    const superbox = jumbfBox('jumb', concat([description, content]));
    const parsed = parseJumbf(superbox);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value).toHaveLength(1);
    expect(parsed.value[0]!.type).toBe('jumb');
    const desc = findJumbfDescription(parsed.value[0]!);
    expect(desc).toMatchObject({
      uuid: '63327061-0011-0010-8000-00aa00389b71',
      label: 'c2pa',
      id: 7,
    });
    expect(jumbfUuidName(desc!.uuid)).toBe('c2pa');
    expect(parsed.value[0]!.children?.map((box) => box.type)).toEqual([
      'jumd',
      'json',
    ]);
    const labelOnly = encoder.encode('c2pa\0');
    const labelOnlyPayload = new Uint8Array(16 + 1 + labelOnly.length);
    labelOnlyPayload.set(uuidBytes('63327061-0011-0010-8000-00aa00389b71'), 0);
    labelOnlyPayload[16] = 0x03;
    labelOnlyPayload.set(labelOnly, 17);
    const labelOnlyParsed = parseJumbf(
      jumbfBox('jumb', jumbfBox('jumd', labelOnlyPayload))
    );
    expect(labelOnlyParsed.ok).toBe(true);
    if (labelOnlyParsed.ok) {
      const labelOnlyDesc = findJumbfDescription(labelOnlyParsed.value[0]!);
      expect(labelOnlyDesc).toMatchObject({label: 'c2pa'});
      expect(labelOnlyDesc?.id).toBeUndefined();
    }
    const extendedBytes = jumbfBox('json', encoder.encode('{}'), true);
    const extended = parseJumbf(extendedBytes);
    expect(extended.ok).toBe(true);
    if (extended.ok) {
      expect(extended.value[0]!.headerLength).toBe(16);
      expect(extended.value[0]!.length).toBe(extendedBytes.length);
      expect(extended.value[0]!.length).toBe(18);
    }
    const highWordHeader = new Uint8Array(16);
    const highWordView = new DataView(highWordHeader.buffer);
    highWordView.setUint32(0, 1, false);
    highWordView.setBigUint64(8, 0x1_00_00_00_00n + 16n, false);
    for (let index = 0; index < 4; index += 1) {
      highWordHeader[4 + index] = 'json'.charCodeAt(index);
    }
    const highWord = parseJumbf(highWordHeader);
    expect(highWord.ok).toBe(false);
    if (!highWord.ok) {
      expect(highWord.error.code).toBe('JUMBF_INVALID');
    }
    expect(
      parseJumbf(new Uint8Array([0, 0, 0, 20, 0x6a, 0x75, 0x6d, 0x62])).ok
    ).toBe(false);
    expect(parseJumbf(superbox, {...DEFAULT_LIMITS, maxTreeDepth: 0}).ok).toBe(
      false
    );
    const nestedSuperbox = jumbfBox(
      'jumb',
      jumbfBox('jumb', jumbfBox('json', encoder.encode('{}')))
    );
    expect(
      parseJumbf(nestedSuperbox, {...DEFAULT_LIMITS, maxTreeDepth: 2}).ok
    ).toBe(true);
    const depthLimited = parseJumbf(nestedSuperbox, {
      ...DEFAULT_LIMITS,
      maxTreeDepth: 1,
    });
    expect(depthLimited.ok).toBe(false);
    if (!depthLimited.ok) {
      expect(depthLimited.error.code).toBe('LIMIT_EXCEEDED');
    }
    const entryLimited = parseJumbf(superbox, {
      ...DEFAULT_LIMITS,
      maxContainerEntries: 1,
    });
    expect(entryLimited.ok).toBe(false);
    if (!entryLimited.ok) {
      expect(entryLimited.error.code).toBe('LIMIT_EXCEEDED');
    }
  });

  test('parses COSE_Sign1 and COSE_Sign without verifying signatures', () => {
    const cert = Uint8Array.of(1, 2, 3, 4);
    const protectedHeader = cborEncode(
      new Map<number, unknown>([
        [1, -7],
        [33, [cert]],
      ])
    );
    const unprotected = new Map<number, unknown>([[4, Uint8Array.of(9)]]);
    const payload = Uint8Array.of(0xaa, 0xbb);
    const signature = new Uint8Array(64).fill(7);
    const sign1Bytes = cborEncode([
      protectedHeader,
      unprotected,
      payload,
      signature,
    ]);
    const sign1 = parseCoseSign1(sign1Bytes);
    expect(sign1.ok).toBe(true);
    if (sign1.ok) {
      expect(sign1.value.protectedHeader.algorithm).toBe(-7);
      expect(coseAlgorithmName(sign1.value.protectedHeader.algorithm!)).toBe(
        'ES256'
      );
      expect(sign1.value.protectedHeader.x5chain).toEqual([cert]);
      expect(sign1.value.payload).toEqual(payload);
      expect(coseCertificates(sign1.value)).toEqual([cert]);
      expect(sign1.value.unprotectedHeader.keyId).toEqual(Uint8Array.of(9));
      expect('verified' in sign1.value).toBe(false);
    }
    const taggedSign1 = parseCoseSign1(
      concat([Uint8Array.of(0xd2), sign1Bytes])
    );
    expect(taggedSign1.ok).toBe(true);
    if (taggedSign1.ok) {
      expect(taggedSign1.value.protectedHeader.algorithm).toBe(-7);
      expect(taggedSign1.value.signature).toEqual(signature);
    }
    const wrongTag = parseCoseSign1(concat([Uint8Array.of(0xd3), sign1Bytes]));
    expect(wrongTag.ok).toBe(false);
    if (!wrongTag.ok) {
      expect(wrongTag.error.code).toBe('COSE_INVALID');
    }
    const signatureProtectedHeader = cborEncode(
      new Map<number, unknown>([
        [1, -7],
        [33, [cert]],
      ])
    );
    const signBytes = cborEncode([
      protectedHeader,
      new Map<number, unknown>([[4, Uint8Array.of(9)]]),
      payload,
      [
        [
          signatureProtectedHeader,
          new Map<number, unknown>([[4, Uint8Array.of(8)]]),
          signature,
        ],
      ],
    ]);
    const sign = parseCoseSign(signBytes);
    expect(sign.ok).toBe(true);
    if (sign.ok) {
      expect(sign.value.protectedHeader.algorithm).toBe(-7);
      expect(sign.value.unprotectedHeader.keyId).toEqual(Uint8Array.of(9));
      expect(sign.value.signatures[0]!.protectedHeader.algorithm).toBe(-7);
      expect(sign.value.signatures[0]!.protectedHeader.x5chain).toEqual([cert]);
      expect(sign.value.signatures[0]!.unprotectedHeader.keyId).toEqual(
        Uint8Array.of(8)
      );
      expect(sign.value.signatures[0]!.signature).toEqual(signature);
      expect(coseCertificates(sign.value.signatures[0]!)).toEqual([cert]);
    }
    expect(parseCoseSign1(protectedHeader).ok).toBe(false);
    expect(parseCoseSign1(new Uint8Array([0xa0])).ok).toBe(false);
  });

  test('maps registered COSE algorithm numbers to their registry names', () => {
    expect(coseAlgorithmName(-8)).toBe('EdDSA');
    expect(coseAlgorithmName(-19)).toBe('Ed25519');
    expect(coseAlgorithmName(-9)).toBe('ESP256');
    expect(coseAlgorithmName(-53)).toBe('Ed448');
    expect(coseAlgorithmName(-47)).toBe('ES256K');
    expect(coseAlgorithmName(-17)).toBe('SHA-512/256');
    expect(coseAlgorithmName(-18)).toBe('SHAKE128');
    expect(coseAlgorithmName(-43)).toBe('SHA-384');
    expect(coseAlgorithmName(-44)).toBe('SHA-512');
    expect(coseAlgorithmName(24)).toBe('ChaCha20/Poly1305');
    expect(coseAlgorithmName(999_999)).toBe('cose-alg-999999');
    expect(coseAlgorithmName('custom')).toBe('custom');
  });

  test('propagates caller limits through COSE protected headers', () => {
    const nestedHeader = cborEncode(
      new Map<number, unknown>([[99, [[[[[0]]]]]]])
    );
    const depthSign1 = cborEncode([
      nestedHeader,
      new Map(),
      null,
      new Uint8Array(),
    ]);
    const depthLimited = parseCoseSign1(depthSign1, {
      ...DEFAULT_LIMITS,
      maxTreeDepth: 2,
    });
    expect(depthLimited.ok).toBe(false);
    if (!depthLimited.ok) {
      expect(depthLimited.error.code).toBe('LIMIT_EXCEEDED');
    }

    let nested: unknown = 0;
    for (let index = 0; index < 20; index += 1) {
      nested = [nested];
    }
    const nestedBytes = cborEncode(nested);
    const nestedLimits = {...DEFAULT_LIMITS, maxTreeDepth: 3};
    for (const result of [
      parseCoseSign1(nestedBytes, nestedLimits),
      parseCoseSign(nestedBytes, nestedLimits),
    ]) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('LIMIT_EXCEEDED');
      }
    }

    const payloadBytes = new Uint8Array(60);
    const paddedProtected = cborEncode(
      new Map<number, unknown>([
        [99, payloadBytes],
        [100, 'x'.repeat(50)],
      ])
    );
    const sign1Bytes = cborEncode([
      paddedProtected,
      new Map(),
      null,
      new Uint8Array(),
    ]);
    const budgetLimited = parseCoseSign1(sign1Bytes, {
      ...DEFAULT_LIMITS,
      maxDecodedMetadataBytes: 150,
    });
    expect(budgetLimited.ok).toBe(false);
    if (!budgetLimited.ok) {
      expect(budgetLimited.error.code).toBe('LIMIT_EXCEEDED');
    }
  });
});

describe('DER and X.509 certificate reader', () => {
  test('builds a DER tree, decodes OIDs and formats names', () => {
    const cert = testCertificate();
    const parsed = parseDer(cert);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value).toHaveLength(1);
    expect(parsed.value[0]!.children).toHaveLength(3);
    const oidNode =
      parsed.value[0]!.children[0]!.children[2]!.children[0]!.children[0]!
        .children[0]!;
    expect(decodeDerOid(oidNode)).toEqual({ok: true, value: '2.5.4.3'});
    expect(formatDerName(oidNode).ok).toBe(false);
    expect(parseDer(new Uint8Array([0x02, 0x02, 0x01])).ok).toBe(false);
    const multiByteOid = parseDer(Uint8Array.of(0x06, 0x03, 0x88, 0x37, 0x03));
    expect(multiByteOid.ok).toBe(true);
    if (multiByteOid.ok) {
      expect(decodeDerOid(multiByteOid.value[0]!)).toEqual({
        ok: true,
        value: '2.999.3',
      });
    }
    const nonMinimalLength = concat([
      Uint8Array.of(0x04, 0x82, 0x00, 0x80),
      new Uint8Array(128),
    ]);
    expect(parseDer(nonMinimalLength).ok).toBe(false);
    expect(parseDer(Uint8Array.of(0x1f, 0x80, 0x01, 0x00)).ok).toBe(false);
    expect(parseDer(Uint8Array.of(0x1f, 0x01, 0x00)).ok).toBe(false);
    expect(parseDer(Uint8Array.of(0x10, 0x00)).ok).toBe(false);
    expect(parseDer(Uint8Array.of(0x22, 0x03, 0x02, 0x01, 0x01)).ok).toBe(
      false
    );
    for (const nonMinimalOidBytes of [
      Uint8Array.of(0x06, 0x02, 0x80, 0x01),
      Uint8Array.of(0x06, 0x03, 0x2a, 0x80, 0x01),
    ]) {
      const nonMinimalOid = parseDer(nonMinimalOidBytes);
      expect(nonMinimalOid.ok).toBe(true);
      if (nonMinimalOid.ok) {
        expect(decodeDerOid(nonMinimalOid.value[0]!).ok).toBe(false);
      }
    }
    const inputLimited = parseDer(cert, {
      ...DEFAULT_LIMITS,
      maxInputBytes: cert.length - 1,
    });
    expect(inputLimited.ok).toBe(false);
    if (!inputLimited.ok) {
      expect(inputLimited.error.code).toBe('LIMIT_EXCEEDED');
    }
    const countLimited = parseDer(cert, {
      ...DEFAULT_LIMITS,
      maxContainerEntries: 1,
    });
    expect(countLimited.ok).toBe(false);
    if (!countLimited.ok) {
      expect(countLimited.error.code).toBe('LIMIT_EXCEEDED');
    }
  });

  test('extracts certificate fields without building or verifying a chain', () => {
    const bytes = testCertificate();
    const parsed = parseX509Certificate(bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value).toMatchObject({
      issuer: 'CN=Test CA',
      subject: 'CN=Test Signer',
      serialNumber: '010203',
      subjectAltName: ['example.com', '127.0.0.1'],
      publicKeyAlgorithm: 'rsaEncryption',
      notBefore: {
        year: 2024,
        month: 1,
        day: 1,
        hour: 0,
        minute: 0,
        second: 0,
        zone: 'stated',
        utcOffsetMinutes: 0,
      },
      notAfter: {year: 2025, month: 1, day: 1},
    });
    expect(parsed.value.der).toEqual(bytes);
    expect(parsed.value.diagnostics).toEqual([]);
    expect(parseX509Certificate(new Uint8Array([0x30, 0x00])).ok).toBe(false);
    const limited = parseX509Certificate(bytes, {
      ...DEFAULT_LIMITS,
      maxTreeDepth: 2,
    });
    expect(limited.ok).toBe(false);
  });

  test('reports a malformed TBSCertificate and keeps its DER bytes', () => {
    const bytes = certificateWithTbs([]);
    const parsed = parseX509Certificate(bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value.der).toEqual(bytes);
    expect(parsed.value.diagnostics.length).toBeGreaterThan(0);
    expect(
      parsed.value.diagnostics.every(
        (diagnostic) => diagnostic.code === 'CERTIFICATE_INVALID'
      )
    ).toBe(true);
    expect(parsed.value.serialNumber).toBeUndefined();
    expect(parsed.value.notBefore).toBeUndefined();
    expect(parsed.value.notAfter).toBeUndefined();
    expect(parsed.value.publicKeyAlgorithm).toBeUndefined();
  });

  test('keeps the public-key algorithm separate from the signature algorithm', () => {
    const sha256WithRsa = seq(oid('1.2.840.113549.1.1.11'), der(0x05, empty));
    const parts = validTbsParts();
    parts[1] = sha256WithRsa;
    parts[5] = seq();
    const parsed = parseX509Certificate(
      certificateWithTbs(parts, sha256WithRsa)
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value.publicKeyAlgorithm).toBeUndefined();
    expect(parsed.value.diagnostics.length).toBeGreaterThan(0);
    expect(parsed.value.diagnostics[0]?.code).toBe('CERTIFICATE_INVALID');
  });

  test('reports a missing subjectPublicKey without dropping the algorithm', () => {
    const parts = validTbsParts();
    parts[5] = seq(algorithmId());
    const bytes = certificateWithTbs(parts);
    const parsed = parseX509Certificate(bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value.publicKeyAlgorithm).toBe('rsaEncryption');
    expect(parsed.value.der).toEqual(bytes);
    expect(parsed.value.diagnostics.length).toBeGreaterThan(0);
    expect(parsed.value.diagnostics[0]?.code).toBe('CERTIFICATE_INVALID');
  });

  test('reports an empty serial integer and malformed outer signature fields', () => {
    const emptySerialParts = validTbsParts();
    emptySerialParts[0] = integer();
    const emptySerialBytes = certificateWithTbs(emptySerialParts);
    const emptySerial = parseX509Certificate(emptySerialBytes);
    expect(emptySerial.ok).toBe(true);
    if (!emptySerial.ok) {
      return;
    }
    expect(emptySerial.value.serialNumber).toBeUndefined();
    expect(emptySerial.value.der).toEqual(emptySerialBytes);
    expect(emptySerial.value.diagnostics.length).toBeGreaterThan(0);
    expect(emptySerial.value.diagnostics[0]?.code).toBe('DER_INVALID');

    const malformedOuterBytes = seq(
      seq(...validTbsParts()),
      integer(1),
      integer(2)
    );
    const malformedOuter = parseX509Certificate(malformedOuterBytes);
    expect(malformedOuter.ok).toBe(true);
    if (!malformedOuter.ok) {
      return;
    }
    expect(malformedOuter.value.der).toEqual(malformedOuterBytes);
    expect(
      malformedOuter.value.diagnostics.some(
        (diagnostic) => diagnostic.code === 'DER_INVALID'
      )
    ).toBe(true);
    expect(
      malformedOuter.value.diagnostics.some(
        (diagnostic) => diagnostic.code === 'CERTIFICATE_INVALID'
      )
    ).toBe(true);
  });

  test('rejects a primitive SEQUENCE in the extensions wrapper', () => {
    const extension = seq(oid('2.5.29.17'), der(0x04, seq()));
    const bytes = certificateWithTbs([
      ...validTbsParts(),
      der(0xa3, der(0x10, extension)),
    ]);
    const parsed = parseX509Certificate(bytes);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe('DER_INVALID');
    }
  });

  test('preserves omitted validity seconds and rejects impossible times', () => {
    const partial = parseX509Certificate(
      validityCertificate(utcTime('2401010000Z'), utcTime('2501010000Z'))
    );
    expect(partial.ok).toBe(true);
    if (!partial.ok) {
      return;
    }
    expect(partial.value.notBefore).toEqual({
      kind: 'temporal',
      includesDate: true,
      includesTime: true,
      year: 2024,
      month: 1,
      day: 1,
      hour: 0,
      minute: 0,
      zone: 'stated',
      utcOffsetMinutes: 0,
      precision: 'minute',
    });
    expect(partial.value.notAfter).toMatchObject({precision: 'minute'});
    expect(partial.value.notAfter).not.toHaveProperty('second');
    expect(partial.value.diagnostics).toEqual([]);

    const generalized = parseX509Certificate(
      validityCertificate(
        generalizedTime('202401010000Z'),
        generalizedTime('202501010000Z')
      )
    );
    expect(generalized.ok).toBe(true);
    if (!generalized.ok) {
      return;
    }
    expect(generalized.value.notBefore).toMatchObject({
      year: 2024,
      precision: 'minute',
      zone: 'stated',
    });
    expect(generalized.value.notBefore).not.toHaveProperty('second');
    expect(generalized.value.diagnostics).toEqual([]);

    const impossible = parseX509Certificate(
      validityCertificate(utcTime('241301000000Z'), utcTime('240101250000Z'))
    );
    expect(impossible.ok).toBe(true);
    if (!impossible.ok) {
      return;
    }
    expect(impossible.value.notBefore).toBeUndefined();
    expect(impossible.value.notAfter).toBeUndefined();
    expect(impossible.value.diagnostics).toHaveLength(2);
    expect(
      impossible.value.diagnostics.every(
        (diagnostic) => diagnostic.code === 'DER_TIME_INVALID'
      )
    ).toBe(true);

    const fractional = parseX509Certificate(
      validityCertificate(
        generalizedTime('20240101000000.125Z'),
        generalizedTime('20250101000000Z')
      )
    );
    expect(fractional.ok).toBe(true);
    if (fractional.ok) {
      expect(fractional.value.notBefore).toMatchObject({
        fractionalSecond: '125',
        precision: 'subsecond',
        zone: 'stated',
        utcOffsetMinutes: 0,
      });
    }

    const floating = parseX509Certificate(
      validityCertificate(
        generalizedTime('20240101000000'),
        generalizedTime('20250101000000')
      )
    );
    expect(floating.ok).toBe(true);
    if (floating.ok) {
      expect(floating.value.notBefore).toMatchObject({
        precision: 'second',
        zone: 'floating',
        utcOffsetMinutes: null,
      });
    }
  });

  test('reports malformed extension bytes and retains unknown extensions', () => {
    const malformedParts = validTbsParts();
    const malformedExtension = seq(
      oid('2.5.29.17'),
      der(0x04, Uint8Array.of(0x30, 0x02, 0x01))
    );
    malformedParts.push(der(0xa3, seq(malformedExtension)));
    const malformedBytes = certificateWithTbs(malformedParts);
    const malformed = parseX509Certificate(malformedBytes);
    expect(malformed.ok).toBe(true);
    if (!malformed.ok) {
      return;
    }
    expect(malformed.value.der).toEqual(malformedBytes);
    expect(malformed.value.subjectAltName).toBeUndefined();
    expect(malformed.value.diagnostics.length).toBeGreaterThan(0);
    expect(malformed.value.diagnostics[0]?.code).toBe('DER_INVALID');

    const unknownExtension = seq(oid('1.2.3.4'), der(0x04, der(0x05, empty)));
    const unknownBytes = certificateWithTbs([
      ...validTbsParts(),
      der(0xa3, seq(unknownExtension)),
    ]);
    const unknown = parseX509Certificate(unknownBytes);
    expect(unknown.ok).toBe(true);
    if (!unknown.ok) {
      return;
    }
    expect(unknown.value.der).toEqual(unknownBytes);
    expect(unknown.value.subjectAltName).toBeUndefined();
    expect(unknown.value.diagnostics).toEqual([]);
  });
});
