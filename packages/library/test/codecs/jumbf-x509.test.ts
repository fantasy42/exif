import {describe, expect, test} from 'vite-plus/test';
import {encode as cborEncode} from 'cborg';
import {
  coseAlgorithmName,
  coseCertificates,
  decodeCbor,
  findJumbfDescription,
  jumbfUuidName,
  parseCoseSign,
  parseCoseSign1,
  parseJumbf,
} from '../../src/codecs/jumbf.ts';
import {
  decodeDerOid,
  formatDerName,
  parseDer,
  parseX509Certificate,
} from '../../src/codecs/x509-der.ts';
import {DEFAULT_LIMITS} from '../../src/core/limits.ts';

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
  payload[16] = 0x03;
  payload.set(labelBytes, 17);
  new DataView(payload.buffer).setUint32(17 + labelBytes.length, id, false);
  return jumbfBox('jumd', payload);
}

describe('CBOR, JUMBF and COSE', () => {
  test('decodes definite/indefinite CBOR and preserves map keys as Map', () => {
    const map = decodeCbor(new Uint8Array([0xa1, 0x01, 0x02]));
    expect(map).toEqual({ok: true, value: new Map([[1, 2]])});
    const indefinite = decodeCbor(new Uint8Array([0x9f, 0x01, 0x02, 0xff]));
    expect(indefinite).toEqual({ok: true, value: [1, 2]});
    expect(decodeCbor(new Uint8Array([0xa2, 0x01, 0x02, 0x01, 0x03])).ok).toBe(
      false
    );
    expect(decodeCbor(new Uint8Array([0x82, 0x01])).ok).toBe(false);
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
    const extended = parseJumbf(jumbfBox('json', encoder.encode('{}'), true));
    expect(extended.ok && extended.value[0]!.length).toBeGreaterThan(16);
    expect(
      parseJumbf(new Uint8Array([0, 0, 0, 20, 0x6a, 0x75, 0x6d, 0x62])).ok
    ).toBe(false);
    expect(parseJumbf(superbox, {...DEFAULT_LIMITS, maxTreeDepth: 0}).ok).toBe(
      false
    );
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
    }
    const signBytes = cborEncode([
      protectedHeader,
      new Map<number, unknown>(),
      payload,
      [[new Uint8Array(), new Map<number, unknown>(), signature]],
    ]);
    const sign = parseCoseSign(signBytes);
    expect(sign.ok && sign.value.signatures[0]!.signature).toEqual(signature);
    expect(parseCoseSign1(protectedHeader).ok).toBe(false);
    expect(parseCoseSign1(new Uint8Array([0xa0])).ok).toBe(false);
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
});
