import {describe, expect, test} from 'vite-plus/test';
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
} from '../../src/codecs/iptc-photoshop.ts';
import {
  JPEG_ICC_PROFILE_HEADER,
  parseIccProfile,
  parseJpegIccChunk,
  reassembleJpegIccChunks,
} from '../../src/codecs/icc.ts';
import {encodeUtf16} from '../../src/core/values.ts';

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
    const noDeclaration = serializeIptcIim([
      {record: 2, dataset: 120, data: Uint8Array.of(0xc3, 0xa9)},
    ]);
    expect(noDeclaration.ok).toBe(true);
    if (noDeclaration.ok) {
      const noDeclChunks = parseIptcIim(noDeclaration.value);
      expect(noDeclChunks.ok).toBe(true);
      if (noDeclChunks.ok) {
        expect(
          decodeIptcText(noDeclChunks.value, noDeclChunks.value[0]!.data).ok
        ).toBe(false);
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
  });

  test('rejects malformed markers, lengths and unsupported charset declarations', () => {
    expect(parseIptcIim(Uint8Array.of(0x1c, 2, 120, 0, 2, 0x41)).ok).toBe(
      false
    );
    expect(parseIptcIim(Uint8Array.of(0x1d, 2, 120, 0, 0)).ok).toBe(false);
    expect(
      parseIptcIim(Uint8Array.of(0x1c, 2, 120, 0x80, 0, 0, 0, 0, 0)).ok
    ).toBe(false);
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
      ]);
      expect(parsed.value[0]!.data).toEqual(Uint8Array.of(1, 2, 3));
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
  });

  test('reassembles JPEG ICC chunks by sequence and rejects incomplete or duplicate sets', () => {
    const profile = makeIccProfile();
    const half = Math.ceil(profile.length / 2);
    const first = new Uint8Array(JPEG_ICC_PROFILE_HEADER.length + 2 + half);
    first.set(asciiEncoder.encode(JPEG_ICC_PROFILE_HEADER), 0);
    first[JPEG_ICC_PROFILE_HEADER.length] = 1;
    first[JPEG_ICC_PROFILE_HEADER.length + 1] = 2;
    first.set(profile.subarray(0, half), JPEG_ICC_PROFILE_HEADER.length + 2);
    const secondData = profile.subarray(half);
    const second = new Uint8Array(
      JPEG_ICC_PROFILE_HEADER.length + 2 + secondData.length
    );
    second.set(asciiEncoder.encode(JPEG_ICC_PROFILE_HEADER), 0);
    second[JPEG_ICC_PROFILE_HEADER.length] = 2;
    second[JPEG_ICC_PROFILE_HEADER.length + 1] = 2;
    second.set(secondData, JPEG_ICC_PROFILE_HEADER.length + 2);
    expect(parseJpegIccChunk(first)).toMatchObject({
      ok: true,
      value: {sequence: 1, total: 2},
    });
    const rebuilt = reassembleJpegIccChunks([first, second]);
    expect(rebuilt.ok && rebuilt.value).toEqual(profile);
    expect(reassembleJpegIccChunks([first]).ok).toBe(false);
    expect(reassembleJpegIccChunks([first, first]).ok).toBe(false);
    const bad = first.slice();
    bad[0] = 0;
    expect(parseJpegIccChunk(bad).ok).toBe(false);
  });
});
