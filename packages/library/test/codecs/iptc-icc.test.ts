import {describe, expect, test} from 'vite-plus/test';

import {parseIccProfile} from '../../src/codecs/icc/index.ts';
import {
  IPTC_CODED_CHARACTER_SET_UTF8,
  PHOTOSHOP_THUMBNAIL_RESOURCE_ID,
  decodeIptcText,
  encodeIptcText,
  iptcCodedCharacterSet,
  parseIptcIim,
  parsePhotoshopIrb,
  serializeIptcIim,
  serializePhotoshopIrb,
  withIptcUtf8Declaration,
} from '../../src/codecs/iptc/index.ts';
import {DEFAULT_LIMITS} from '../../src/core/primitives/limits.ts';
import {encodeUtf16} from '../../src/core/values/index.ts';
import {
  JPEG_ICC_PROFILE_HEADER,
  parseJpegIccChunk,
  reassembleJpegIccChunks,
} from '../../src/formats/jpeg/carriers/icc.ts';

const asciiEncoder = new TextEncoder();

describe('IPTC-IIM and Photoshop resources', () => {
  test('round-trips datasets, preserves duplicates and decodes UTF-8 only on declaration', () => {
    const datasets = withIptcUtf8Declaration([
      {record: 2, dataset: 80, data: asciiEncoder.encode('Alice')},
      {record: 2, dataset: 80, data: asciiEncoder.encode('Bob')},
      {record: 2, dataset: 120, data: asciiEncoder.encode('你好')},
    ]);
    const serialized = serializeIptcIim(datasets);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) {
      return;
    }
    const parsed = parseIptcIim(serialized.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value).toHaveLength(4);
    expect(parsed.value[1]!.record).toBe(2);
    expect(parsed.value[1]!.dataset).toBe(80);
    expect(parsed.value[1]!.data).toEqual(asciiEncoder.encode('Alice'));
    expect(parsed.value[2]!.data).toEqual(asciiEncoder.encode('Bob'));
    expect(iptcCodedCharacterSet(parsed.value)).toBe('utf8');
    expect(decodeIptcText(parsed.value, parsed.value[3]!.data)).toEqual({
      ok: true,
      value: {kind: 'text', text: '你好'},
    });
    expect(decodeIptcText(parsed.value, Uint8Array.of(0xc3, 0x28)).ok).toBe(
      false
    );
    const noDeclaration = serializeIptcIim([
      {record: 2, dataset: 120, data: Uint8Array.of(0xc3, 0xa9)},
    ]);
    expect(noDeclaration.ok).toBe(true);
    if (noDeclaration.ok) {
      const noDeclChunks = parseIptcIim(noDeclaration.value);
      expect(noDeclChunks.ok).toBe(true);
      if (noDeclChunks.ok) {
        expect(iptcCodedCharacterSet(noDeclChunks.value)).toBe('iso646');
        expect(
          decodeIptcText(noDeclChunks.value, noDeclChunks.value[0]!.data).ok
        ).toBe(false);
        expect(
          decodeIptcText(noDeclChunks.value, asciiEncoder.encode('plain'))
        ).toEqual({
          ok: true,
          value: {kind: 'text', text: 'plain'},
        });
      }
    }
    const replacedDeclaration = withIptcUtf8Declaration([
      {record: 1, dataset: 90, data: Uint8Array.of(0x1b, 0x24, 0x42)},
      {record: 2, dataset: 120, data: asciiEncoder.encode('caption')},
    ]);
    expect(replacedDeclaration).toHaveLength(2);
    expect(
      replacedDeclaration.filter(
        (dataset) => dataset.record === 1 && dataset.dataset === 90
      )
    ).toEqual([
      {
        record: 1,
        dataset: 90,
        data: IPTC_CODED_CHARACTER_SET_UTF8,
      },
    ]);
    expect(replacedDeclaration[1]).toEqual({
      record: 2,
      dataset: 120,
      data: asciiEncoder.encode('caption'),
    });
    const replacedSerialized = serializeIptcIim(replacedDeclaration);
    expect(replacedSerialized.ok).toBe(true);
    if (replacedSerialized.ok) {
      const replacedParsed = parseIptcIim(replacedSerialized.value);
      expect(replacedParsed.ok).toBe(true);
      if (replacedParsed.ok) {
        expect(iptcCodedCharacterSet(replacedParsed.value)).toBe('utf8');
      }
    }
  });

  test('uses the extended one-to-four byte length-of-length field', () => {
    const data = new Uint8Array(33_000).fill(0x41);
    const serialized = serializeIptcIim([{record: 2, dataset: 120, data}]);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) {
      return;
    }
    expect(serialized.value[3]).toBe(0x80);
    expect(serialized.value[4]).toBe(2);
    const parsed = parseIptcIim(serialized.value);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value[0]!.data).toEqual(data);
      expect(parsed.value[0]!.offset).toBe(0);
    }
    for (const lengthBytes of [1, 2, 3, 4]) {
      const input = new Uint8Array(6 + lengthBytes);
      input.set([0x1c, 2, 120, 0x80, lengthBytes], 0);
      input[4 + lengthBytes] = 1;
      input[5 + lengthBytes] = 0x41;
      const extended = parseIptcIim(input);
      expect(extended.ok).toBe(true);
      if (extended.ok) {
        expect(extended.value).toHaveLength(1);
        expect(extended.value[0]!.data).toEqual(Uint8Array.of(0x41));
      }
    }
    const standardBoundary = new Uint8Array(0x7f_ff).fill(0x42);
    const standard = serializeIptcIim([
      {record: 2, dataset: 120, data: standardBoundary},
    ]);
    expect(standard.ok).toBe(true);
    if (standard.ok) {
      expect(Array.from(standard.value.subarray(3, 5))).toEqual([0x7f, 0xff]);
    }
    const extendedBoundary = new Uint8Array(0x80_00).fill(0x42);
    const extended = serializeIptcIim([
      {record: 2, dataset: 120, data: extendedBoundary},
    ]);
    expect(extended.ok).toBe(true);
    if (extended.ok) {
      expect(Array.from(extended.value.subarray(3, 7))).toEqual([
        0x80, 2, 0x80, 0x00,
      ]);
      const roundTripped = parseIptcIim(extended.value);
      expect(roundTripped.ok).toBe(true);
      if (roundTripped.ok) {
        expect(roundTripped.value[0]!.data).toEqual(extendedBoundary);
      }
    }
    for (const [size, lengthBytes, payloadByte] of [
      [0x1_00_00, 3, 0x43],
      [0x1_00_00_00, 4, 0x44],
    ] as const) {
      const large = new Uint8Array(size).fill(payloadByte);
      const largeSerialized = serializeIptcIim([
        {record: 2, dataset: 120, data: large},
      ]);
      expect(largeSerialized.ok).toBe(true);
      if (largeSerialized.ok) {
        expect(largeSerialized.value[3]).toBe(0x80);
        expect(largeSerialized.value[4]).toBe(lengthBytes);
        const largeParsed = parseIptcIim(largeSerialized.value);
        expect(largeParsed.ok).toBe(true);
        if (largeParsed.ok) {
          expect(largeParsed.value[0]!.data.byteLength).toBe(size);
          expect(largeParsed.value[0]!.data[0]).toBe(payloadByte);
          expect(largeParsed.value[0]!.data[size - 1]).toBe(payloadByte);
        }
      }
    }
  });

  test('rejects malformed markers, lengths and unsupported charset declarations', () => {
    expect(parseIptcIim(Uint8Array.of(0x1c, 2, 120, 0, 2, 0x41)).ok).toBe(
      false
    );
    expect(parseIptcIim(Uint8Array.of(0x1d, 2, 120, 0, 0)).ok).toBe(false);
    expect(
      parseIptcIim(Uint8Array.of(0x1c, 2, 120, 0x80, 0, 0, 0, 0, 0)).ok
    ).toBe(false);
    expect(
      parseIptcIim(Uint8Array.of(0x1c, 2, 120, 0x80, 5, 0, 0, 0, 1, 0x41)).ok
    ).toBe(false);
    expect(parseIptcIim(Uint8Array.of(0x1c, 2, 120, 0x80, 2, 0x01)).ok).toBe(
      false
    );
    expect(
      parseIptcIim(Uint8Array.of(0x1c, 2, 120, 0x80, 2, 0, 16, 0x41)).ok
    ).toBe(false);
    expect(
      parseIptcIim(Uint8Array.of(0x1c, 2, 120, 0x80, 4, 0xff, 0xff, 0xff, 0xff))
        .ok
    ).toBe(false);
    const overLimit = parseIptcIim(
      Uint8Array.of(0x1c, 2, 120, 0x80, 1, 5, 1, 2, 3, 4, 5),
      {...DEFAULT_LIMITS, maxSingleDecodedValueBytes: 4}
    );
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) {
      expect(overLimit.error.code).toBe('LIMIT_EXCEEDED');
    }
    const badCharsetBytes = serializeIptcIim([
      {record: 1, dataset: 90, data: Uint8Array.of(0x1b, 0x24, 0x42)},
      {record: 2, dataset: 120, data: asciiEncoder.encode('x')},
    ]);
    expect(badCharsetBytes.ok).toBe(true);
    if (badCharsetBytes.ok) {
      const badCharset = parseIptcIim(badCharsetBytes.value);
      expect(badCharset.ok && iptcCodedCharacterSet(badCharset.value)).toBe(
        'unsupported'
      );
      expect(
        badCharset.ok &&
          decodeIptcText(badCharset.value, asciiEncoder.encode('x')).ok
      ).toBe(false);
    }
    expect(encodeIptcText('é', 'iso646').ok).toBe(false);
    expect(encodeIptcText('é', 'utf8').ok).toBe(true);
    expect(Array.from(IPTC_CODED_CHARACTER_SET_UTF8)).toEqual([
      0x1b, 0x25, 0x47,
    ]);
  });

  test('parses and serializes Photoshop IRB resources with even padding', () => {
    const resources = [
      {id: 0x04_04, name: 'IPTC', data: Uint8Array.of(1, 2, 3)},
      {
        id: PHOTOSHOP_THUMBNAIL_RESOURCE_ID,
        name: '',
        data: new Uint8Array(20).fill(7),
      },
      {id: 0x12_34, name: 'Vendor', data: Uint8Array.of(9, 8, 7, 6, 5)},
    ];
    const serialized = serializePhotoshopIrb(resources);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) {
      return;
    }
    expect(serialized.value.byteLength % 2).toBe(0);
    const parsed = parsePhotoshopIrb(serialized.value);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(
        parsed.value.map((resource) => [resource.id, resource.name])
      ).toEqual([
        [0x04_04, 'IPTC'],
        [PHOTOSHOP_THUMBNAIL_RESOURCE_ID, ''],
        [0x12_34, 'Vendor'],
      ]);
      expect(parsed.value[0]!.data).toEqual(Uint8Array.of(1, 2, 3));
      expect(parsed.value[2]!.data).toEqual(Uint8Array.of(9, 8, 7, 6, 5));
      const reserialized = serializePhotoshopIrb(
        parsed.value.map((resource) => ({
          id: resource.id,
          name: resource.name,
          data: resource.data,
        }))
      );
      expect(reserialized.ok).toBe(true);
      if (reserialized.ok) {
        expect(reserialized.value).toEqual(serialized.value);
      }
    }
    const sliced = serialized.value.slice(0, serialized.value.byteLength - 2);
    expect(parsePhotoshopIrb(sliced).ok).toBe(false);
  });
});

function makeIccDescription(
  description: string,
  type: 'desc' | 'mluc'
): Uint8Array {
  if (type === 'desc') {
    const bytes = new Uint8Array(12 + description.length + 1);
    bytes.set([0x64, 0x65, 0x73, 0x63], 0);
    new DataView(bytes.buffer).setUint32(8, description.length + 1, false);
    bytes.set(asciiEncoder.encode(description), 12);
    return bytes;
  }
  const utf16 = encodeUtf16(description, false);
  const bytes = new Uint8Array(16 + 12 + utf16.length);
  const view = new DataView(bytes.buffer);
  bytes.set([0x6d, 0x6c, 0x75, 0x63], 0);
  view.setUint32(8, 1, false);
  view.setUint32(12, 12, false);
  bytes.set([0x65, 0x6e, 0x55, 0x53], 16);
  view.setUint32(20, utf16.length, false);
  view.setUint32(24, 28, false);
  bytes.set(utf16, 28);
  return bytes;
}

function makeIccProfile(type: 'desc' | 'mluc' = 'desc'): Uint8Array {
  const descriptionBytes = makeIccDescription(
    type === 'desc' ? 'Test RGB profile' : '多语言 Profile',
    type
  );
  const total = 128 + 4 + 12 + descriptionBytes.length;
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, total, false);
  bytes.set([0x54, 0x45, 0x53, 0x54], 4);
  bytes[8] = 4;
  bytes[9] = 3;
  bytes.set([0x6d, 0x6e, 0x74, 0x72], 12);
  bytes.set([0x52, 0x47, 0x42, 0x20], 16);
  bytes.set([0x58, 0x59, 0x5a, 0x20], 20);
  bytes.set([0x61, 0x63, 0x73, 0x70], 36);
  bytes.set([0x41, 0x44, 0x42, 0x45], 40);
  view.setUint32(64, 0, false);
  bytes.set([0x54, 0x45, 0x53, 0x54], 80);
  view.setUint32(128, 1, false);
  bytes.set(
    type === 'desc' ? [0x64, 0x65, 0x73, 0x63] : [0x6d, 0x6c, 0x75, 0x63],
    132
  );
  view.setUint32(136, 144, false);
  view.setUint32(140, descriptionBytes.length, false);
  bytes.set(descriptionBytes, 144);
  return bytes;
}

function makeProfileWithDescription(descriptionBytes: Uint8Array): Uint8Array {
  const total = 128 + 4 + 12 + descriptionBytes.length;
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, total, false);
  bytes[8] = 4;
  bytes[9] = 3;
  bytes.set([0x6d, 0x6e, 0x74, 0x72], 12);
  bytes.set([0x52, 0x47, 0x42, 0x20], 16);
  bytes.set([0x58, 0x59, 0x5a, 0x20], 20);
  bytes.set([0x61, 0x63, 0x73, 0x70], 36);
  view.setUint32(128, 1, false);
  bytes.set(descriptionBytes.subarray(0, 4), 132);
  view.setUint32(136, 144, false);
  view.setUint32(140, descriptionBytes.length, false);
  bytes.set(descriptionBytes, 144);
  return bytes;
}

function makeJpegIccChunk(
  sequence: number,
  total: number,
  data: Uint8Array
): Uint8Array {
  const chunk = new Uint8Array(
    JPEG_ICC_PROFILE_HEADER.length + 2 + data.length
  );
  chunk.set(asciiEncoder.encode(JPEG_ICC_PROFILE_HEADER), 0);
  chunk[JPEG_ICC_PROFILE_HEADER.length] = sequence;
  chunk[JPEG_ICC_PROFILE_HEADER.length + 1] = total;
  chunk.set(data, JPEG_ICC_PROFILE_HEADER.length + 2);
  return chunk;
}

describe('ICC profiles and JPEG ICC chunks', () => {
  test('reads the header and desc/mluc descriptions without altering bytes', () => {
    for (const type of ['desc', 'mluc'] as const) {
      const bytes = makeIccProfile(type);
      const profile = parseIccProfile(bytes);
      expect(profile.ok).toBe(true);
      if (!profile.ok) {
        continue;
      }
      expect(profile.value.header).toMatchObject({
        profileSize: bytes.byteLength,
        profileClass: 'mntr',
        colorSpace: 'RGB ',
        pcs: 'XYZ ',
        signature: 'acsp',
      });
      expect(profile.value.description).toBe(
        type === 'desc' ? 'Test RGB profile' : '多语言 Profile'
      );
      expect(profile.value.bytes).toBe(bytes);
      expect(profile.value.diagnostics).toEqual([]);
    }
  });

  test('rejects non-ICC data and out-of-bounds tags', () => {
    const bytes = makeIccProfile();
    const badMagic = bytes.slice();
    badMagic[36] = 0x00;
    expect(parseIccProfile(badMagic)).toMatchObject({
      ok: false,
      error: {code: 'ICC_INVALID'},
    });
    const badTag = bytes.slice();
    new DataView(badTag.buffer).setUint32(136, badTag.byteLength, false);
    expect(parseIccProfile(badTag).ok).toBe(false);
    expect(parseIccProfile(new Uint8Array(10)).ok).toBe(false);
    const shorter = bytes.slice(0, bytes.byteLength - 2);
    const declared = new DataView(shorter.buffer);
    declared.setUint32(0, bytes.byteLength, false);
    const parsed = parseIccProfile(shorter);
    expect(parsed.ok).toBe(false);
    const mismatched = bytes.slice();
    new DataView(mismatched.buffer).setUint32(0, bytes.byteLength - 1, false);
    const warning = parseIccProfile(mismatched);
    expect(
      warning.ok && warning.value.diagnostics.map((item) => item.code)
    ).toContain('ICC_SIZE_MISMATCH');
    for (const length of [12, 13, 14, 15]) {
      const truncatedMluc = new Uint8Array(length);
      truncatedMluc.set([0x6d, 0x6c, 0x75, 0x63], 0);
      new DataView(truncatedMluc.buffer).setUint32(8, 1, false);
      const truncated = parseIccProfile(
        makeProfileWithDescription(truncatedMluc)
      );
      expect(truncated.ok).toBe(true);
      if (truncated.ok) {
        expect(truncated.value.description).toBeUndefined();
        expect(truncated.value.diagnostics.map((item) => item.code)).toContain(
          'ICC_DESCRIPTION_INVALID'
        );
      }
    }
    const oversizedDesc = new Uint8Array(12);
    oversizedDesc.set([0x64, 0x65, 0x73, 0x63], 0);
    new DataView(oversizedDesc.buffer).setUint32(8, 0xff_ff_ff_ff, false);
    const oversized = parseIccProfile(
      makeProfileWithDescription(oversizedDesc)
    );
    expect(oversized.ok).toBe(true);
    if (oversized.ok) {
      expect(oversized.value.description).toBeUndefined();
      expect(oversized.value.diagnostics.map((item) => item.code)).toContain(
        'ICC_DESCRIPTION_INVALID'
      );
    }
    const malformedMluc = new Uint8Array(16);
    malformedMluc.set([0x6d, 0x6c, 0x75, 0x63], 0);
    const malformedMlucView = new DataView(malformedMluc.buffer);
    malformedMlucView.setUint32(8, 1, false);
    malformedMlucView.setUint32(12, 0, false);
    const malformed = parseIccProfile(
      makeProfileWithDescription(malformedMluc)
    );
    expect(malformed.ok).toBe(true);
    if (malformed.ok) {
      expect(malformed.value.description).toBeUndefined();
      expect(malformed.value.diagnostics.map((item) => item.code)).toContain(
        'ICC_DESCRIPTION_INVALID'
      );
    }
  });

  test('reassembles JPEG ICC chunks by sequence and rejects incomplete or duplicate sets', () => {
    const profile = makeIccProfile();
    const half = Math.ceil(profile.length / 2);
    const first = makeJpegIccChunk(1, 2, profile.subarray(0, half));
    const second = makeJpegIccChunk(2, 2, profile.subarray(half));
    expect(parseJpegIccChunk(first)).toMatchObject({
      ok: true,
      value: {sequence: 1, total: 2},
    });
    const rebuilt = reassembleJpegIccChunks([first, second]);
    expect(rebuilt.ok && rebuilt.value).toEqual(profile);
    const reversed = reassembleJpegIccChunks([second, first]);
    expect(reversed.ok && reversed.value).toEqual(profile);
    expect(reassembleJpegIccChunks([first]).ok).toBe(false);
    expect(reassembleJpegIccChunks([first, first]).ok).toBe(false);
    const disagreeingSecond = second.slice();
    disagreeingSecond[JPEG_ICC_PROFILE_HEADER.length + 1] = 3;
    expect(parseJpegIccChunk(disagreeingSecond)).toMatchObject({
      ok: true,
      value: {sequence: 2, total: 3},
    });
    expect(reassembleJpegIccChunks([first, disagreeingSecond]).ok).toBe(false);
    for (const [sequence, total] of [
      [0, 2],
      [3, 2],
      [1, 0],
    ] as const) {
      expect(
        parseJpegIccChunk(
          makeJpegIccChunk(sequence, total, new Uint8Array([1]))
        ).ok
      ).toBe(false);
    }
    const duplicatedSequence = makeJpegIccChunk(
      1,
      3,
      profile.subarray(0, half)
    );
    const third = makeJpegIccChunk(3, 3, new Uint8Array([3]));
    expect(
      reassembleJpegIccChunks([duplicatedSequence, duplicatedSequence, third])
        .ok
    ).toBe(false);
    const bad = first.slice();
    bad[0] = 0;
    expect(parseJpegIccChunk(bad).ok).toBe(false);
  });
});
