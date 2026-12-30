import {describe, expect, test} from 'vite-plus/test';

import {
  CONTENT_TYPES_NAMESPACE,
  checkOpcPartNames,
  contentTypeForPart,
  editOpcXmlAttribute,
  mapLogicalPartNameToZipName,
  mapOpcPartNamesToZipNames,
  mapZipNameToLogicalPartName,
  parseContentTypes,
  parseRelationships,
  RELATIONSHIPS_NAMESPACE,
  relationshipsPartNameFor,
  traverseOpcRelationships,
} from '../../src/codecs/opc/index.ts';
import {
  buildZip,
  crc32,
  parseZip,
  readZipEntry,
  rewriteZipEntries,
} from '../../src/codecs/zip/index.ts';
import {DEFAULT_LIMITS} from '../../src/core/primitives/limits.ts';
import {encodeUtf8} from '../../src/core/values/index.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sampleZip() {
  const built = buildZip([
    {
      name: 'word/document.xml',
      data: encoder.encode('<doc>old</doc>'),
      method: 'deflate',
    },
    {
      name: 'docProps/core.xml',
      data: encoder.encode('<core>stay</core>'),
      method: 'stored',
    },
    {name: 'docProps/thumbnail.jpeg', data: Uint8Array.of(1, 2, 3, 4, 5)},
  ]);
  if (!built.ok) {
    throw new Error(built.error.message);
  }
  const archive = parseZip(built.value);
  if (!archive.ok) {
    throw new Error(archive.error.message);
  }
  return {bytes: built.value, archive: archive.value};
}

function parseOrThrow(bytes: Uint8Array) {
  const parsed = parseZip(bytes);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

function replaceLocalOffsetWithZip64Extra(
  bytes: Uint8Array,
  payload: Uint8Array
): Uint8Array {
  const archive = parseOrThrow(bytes);
  const entry = archive.entries[0]!;
  const centralStart = entry.centralDirectoryOffset;
  const centralHeaderEnd = centralStart + 46 + entry.rawName.byteLength;
  const extra = new Uint8Array(4 + payload.byteLength);
  const extraView = new DataView(extra.buffer);
  extraView.setUint16(0, 0x00_01, true);
  extraView.setUint16(2, payload.byteLength, true);
  extra.set(payload, 4);
  const output = new Uint8Array(bytes.byteLength + extra.byteLength);
  output.set(bytes.subarray(0, centralHeaderEnd), 0);
  output.set(extra, centralHeaderEnd);
  const eocdStart = centralHeaderEnd + extra.byteLength;
  output.set(bytes.subarray(archive.eocdOffset), eocdStart);
  const centralHeader = new DataView(output.buffer, centralStart, 46);
  centralHeader.setUint16(30, extra.byteLength, true);
  centralHeader.setUint32(42, 0xff_ff_ff_ff, true);
  new DataView(output.buffer).setUint32(
    eocdStart + 12,
    archive.centralDirectorySize + extra.byteLength,
    true
  );
  return output;
}

describe('ZIP parsing, entry reads and byte-preserving rewrites', () => {
  test('round-trips stored and deflated entries with CRC checks', () => {
    const {archive} = sampleZip();
    expect(archive.entries.map((entry) => entry.name)).toEqual([
      'word/document.xml',
      'docProps/core.xml',
      'docProps/thumbnail.jpeg',
    ]);
    for (const entry of archive.entries) {
      const data = readZipEntry(archive, entry);
      expect(data.ok).toBe(true);
      if (data.ok) {
        expect(crc32(data.value)).toBe(entry.crc32);
      }
    }
    const documentData = readZipEntry(archive, archive.entries[0]!);
    expect(documentData.ok && decoder.decode(documentData.value)).toBe(
      '<doc>old</doc>'
    );
  });

  test('reads a ZIP view whose byteOffset is not zero', () => {
    const {bytes} = sampleZip();
    const padded = new Uint8Array(bytes.byteLength + 3);
    padded.set(bytes, 3);
    const parsed = parseZip(padded.subarray(3));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const data = readZipEntry(parsed.value, parsed.value.entries[0]!);
      expect(data.ok && decoder.decode(data.value)).toBe('<doc>old</doc>');
    }
  });

  test('rewrites one entry and keeps every untouched local record byte-identical', () => {
    const {archive} = sampleZip();
    const originalRecords = new Map(
      archive.entries.map((entry) => [
        entry.name,
        archive.bytes.slice(entry.localHeaderOffset, entry.recordEnd),
      ])
    );
    const output = rewriteZipEntries(
      archive,
      new Map([
        ['word/document.xml', encoder.encode('<doc>new and longer</doc>')],
      ])
    );
    expect(output.ok).toBe(true);
    if (!output.ok) {
      return;
    }
    const next = parseZip(output.value);
    expect(next.ok).toBe(true);
    if (!next.ok) {
      return;
    }
    for (const entry of next.value.entries) {
      if (entry.name === 'word/document.xml') {
        const read = readZipEntry(next.value, entry);
        expect(read.ok && decoder.decode(read.value)).toBe(
          '<doc>new and longer</doc>'
        );
      } else {
        expect(
          output.value.slice(entry.localHeaderOffset, entry.recordEnd)
        ).toEqual(originalRecords.get(entry.name));
        const read = readZipEntry(next.value, entry);
        expect(read.ok).toBe(true);
      }
    }
  });

  test('rejects CRC corruption, truncation and bad central offsets', () => {
    const {archive} = sampleZip();
    const stored = archive.entries.find((entry) => entry.method === 0)!;
    const corrupt = archive.bytes.slice();
    corrupt[stored.dataOffset] = (corrupt[stored.dataOffset]! ^ 0xff) & 0xff;
    const parsed = parseZip(corrupt);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const corruptStored = parsed.value.entries.find(
        (entry) => entry.name === stored.name
      )!;
      expect(readZipEntry(parsed.value, corruptStored)).toMatchObject({
        ok: false,
        error: {code: 'ZIP_INVALID'},
      });
    }
    expect(parseZip(archive.bytes.slice(0, archive.bytes.length - 5)).ok).toBe(
      false
    );
    const badCentral = archive.bytes.slice();
    new DataView(badCentral.buffer).setUint32(
      archive.eocdOffset + 16,
      archive.centralDirectoryOffset + 1,
      true
    );
    expect(parseZip(badCentral).ok).toBe(false);
  });

  test('parses ZIP64 end records but refuses ZIP64 rewrites in this helper', () => {
    const built = buildZip([
      {name: 'one.txt', data: encoder.encode('one'), method: 'stored'},
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const baseline = parseZip(built.value);
    expect(baseline.ok).toBe(true);
    if (!baseline.ok) {
      return;
    }
    const withoutEocd = built.value.slice(0, built.value.length - 22);
    const zip64 = new Uint8Array(withoutEocd.length + 56 + 20 + 22);
    zip64.set(withoutEocd, 0);
    const zip64Offset = withoutEocd.length;
    const record = new DataView(zip64.buffer, zip64Offset, 56);
    record.setUint32(0, 0x06_06_4b_50, true);
    record.setUint32(4, 44, true);
    record.setUint16(12, 45, true);
    record.setUint16(14, 45, true);
    record.setUint32(16, 0, true);
    record.setUint32(20, 0, true);
    record.setBigUint64(24, 1n, true);
    record.setBigUint64(32, 1n, true);
    record.setBigUint64(40, BigInt(baseline.value.centralDirectorySize), true);
    record.setBigUint64(
      48,
      BigInt(baseline.value.centralDirectoryOffset),
      true
    );
    const locatorOffset = zip64Offset + 56;
    const locator = new DataView(zip64.buffer, locatorOffset, 20);
    locator.setUint32(0, 0x07_06_4b_50, true);
    locator.setUint32(4, 0, true);
    locator.setUint32(8, 1, true);
    locator.setBigUint64(12, BigInt(zip64Offset), true);
    const eocdOffset = locatorOffset + 20;
    const eocd = new DataView(zip64.buffer, eocdOffset, 22);
    eocd.setUint32(0, 0x06_05_4b_50, true);
    eocd.setUint16(8, 0xff_ff, true);
    eocd.setUint16(10, 0xff_ff, true);
    eocd.setUint32(12, 0xff_ff_ff_ff, true);
    eocd.setUint32(16, 0xff_ff_ff_ff, true);
    const parsed = parseZip(zip64);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.usesZip64).toBe(true);
      expect(readZipEntry(parsed.value, parsed.value.entries[0]!).ok).toBe(
        true
      );
      expect(
        rewriteZipEntries(
          parsed.value,
          new Map([['one.txt', encoder.encode('two')]])
        )
      ).toMatchObject({ok: false, error: {code: 'UNSUPPORTED_FEATURE'}});
    }
  });
  test('rejects duplicate ZIP entry names when building and parsing', () => {
    expect(
      buildZip([
        {name: 'same.txt', data: encoder.encode('one'), method: 'stored'},
        {name: 'same.txt', data: encoder.encode('two'), method: 'stored'},
      ])
    ).toMatchObject({ok: false, error: {code: 'ZIP_INVALID'}});

    const built = buildZip([
      {name: 'a.txt', data: encoder.encode('one'), method: 'stored'},
      {name: 'b.txt', data: encoder.encode('two'), method: 'stored'},
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const archive = parseOrThrow(built.value);
    const second = archive.entries.find((entry) => entry.name === 'b.txt')!;
    const duplicate = built.value.slice();
    duplicate.set(encoder.encode('a.txt'), second.localHeaderOffset + 30);
    duplicate.set(encoder.encode('a.txt'), second.centralDirectoryOffset + 46);
    expect(parseZip(duplicate)).toMatchObject({
      ok: false,
      error: {code: 'ZIP_INVALID'},
    });
  });

  test('charges ZIP entry names to maxStringCodeUnits', () => {
    const built = buildZip([
      {name: 'aaaa.txt', data: new Uint8Array(), method: 'stored'},
      {name: 'bbbb.txt', data: new Uint8Array(), method: 'stored'},
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    expect(
      parseZip(built.value, {...DEFAULT_LIMITS, maxStringCodeUnits: 8})
    ).toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    expect(
      parseZip(built.value, {...DEFAULT_LIMITS, maxStringCodeUnits: 16}).ok
    ).toBe(true);
  });

  test('enforces ZIP input and entry-count limits', () => {
    const built = buildZip([
      {name: 'one.txt', data: encoder.encode('one'), method: 'stored'},
      {name: 'two.txt', data: encoder.encode('two'), method: 'stored'},
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    expect(
      parseZip(built.value, {
        ...DEFAULT_LIMITS,
        maxInputBytes: built.value.byteLength - 1,
      })
    ).toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    expect(
      parseZip(built.value, {...DEFAULT_LIMITS, maxContainerEntries: 2}).ok
    ).toBe(true);
    expect(
      parseZip(built.value, {...DEFAULT_LIMITS, maxContainerEntries: 1})
    ).toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
  });

  test('charges decoded ZIP entry data to maxDecodedMetadataBytes', () => {
    const content = new Uint8Array(1000).fill(7);
    for (const method of ['stored', 'deflate'] as const) {
      const built = buildZip([{name: 'data.bin', data: content, method}]);
      expect(built.ok).toBe(true);
      if (!built.ok) {
        continue;
      }
      const archive = parseOrThrow(built.value);
      const entry = archive.entries[0]!;
      expect(
        readZipEntry(archive, entry, {
          ...DEFAULT_LIMITS,
          maxDecodedMetadataBytes: 999,
        })
      ).toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
      expect(
        readZipEntry(archive, entry, {
          ...DEFAULT_LIMITS,
          maxSingleDecodedValueBytes: 999,
        })
      ).toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
      const boundary = readZipEntry(archive, entry, {
        ...DEFAULT_LIMITS,
        maxDecodedMetadataBytes: 1000,
      });
      expect(boundary.ok).toBe(true);
    }
  });

  test('rejects encrypted ZIP entries on read and rewrite', () => {
    const built = buildZip([
      {name: 'secret.txt', data: encoder.encode('one'), method: 'stored'},
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseOrThrow(built.value);
    const entry = parsed.entries[0]!;
    const encrypted = built.value.slice();
    const view = new DataView(encrypted.buffer);
    view.setUint16(entry.localHeaderOffset + 6, entry.flags | 0x00_01, true);
    view.setUint16(
      entry.centralDirectoryOffset + 8,
      entry.flags | 0x00_01,
      true
    );
    const archive = parseOrThrow(encrypted);
    expect(archive.entries[0]!.encrypted).toBe(true);
    expect(readZipEntry(archive, archive.entries[0]!)).toMatchObject({
      ok: false,
      error: {code: 'UNSUPPORTED_FEATURE'},
    });
    expect(
      rewriteZipEntries(
        archive,
        new Map([['secret.txt', encoder.encode('two')]])
      )
    ).toMatchObject({ok: false, error: {code: 'UNSUPPORTED_FEATURE'}});
  });

  test('rejects unsupported ZIP compression on read and rewrite', () => {
    const built = buildZip([
      {name: 'data.bin', data: encoder.encode('one'), method: 'stored'},
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseOrThrow(built.value);
    const entry = parsed.entries[0]!;
    const unsupported = built.value.slice();
    const view = new DataView(unsupported.buffer);
    view.setUint16(entry.localHeaderOffset + 8, 12, true);
    view.setUint16(entry.centralDirectoryOffset + 10, 12, true);
    const archive = parseOrThrow(unsupported);
    expect(archive.entries[0]!.method).toBe(12);
    expect(readZipEntry(archive, archive.entries[0]!)).toMatchObject({
      ok: false,
      error: {code: 'UNSUPPORTED_FEATURE'},
    });
    expect(
      rewriteZipEntries(archive, new Map([['data.bin', encoder.encode('two')]]))
    ).toMatchObject({ok: false, error: {code: 'UNSUPPORTED_FEATURE'}});
  });

  test('rejects ZIP entry records that overlap another record', () => {
    const {archive} = sampleZip();
    const stored = archive.entries.find(
      (entry) => entry.name === 'docProps/core.xml'
    )!;
    const overlapping = archive.bytes.slice();
    const view = new DataView(overlapping.buffer);
    const larger = stored.compressedSize + 1;
    view.setUint32(stored.localHeaderOffset + 18, larger, true);
    view.setUint32(stored.localHeaderOffset + 22, larger, true);
    view.setUint32(stored.centralDirectoryOffset + 20, larger, true);
    view.setUint32(stored.centralDirectoryOffset + 24, larger, true);
    const rejected = parseZip(overlapping);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe('ZIP_INVALID');
      expect(rejected.error.message).toMatch(/overlap/i);
    }
  });

  test('rejects a data descriptor that overlaps the central directory', () => {
    const built = buildZip([
      {name: 'one.txt', data: encoder.encode('one'), method: 'stored'},
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const source = parseOrThrow(built.value);
    const entry = source.entries[0]!;
    const dataEnd = entry.recordEnd;
    const descriptorSize = 16;
    const centralOffset = dataEnd + descriptorSize - 4;
    const centralRecord = built.value.slice(
      entry.centralDirectoryOffset,
      entry.centralDirectoryOffset + source.centralDirectorySize
    );
    const eocdBytes = built.value.slice(source.eocdOffset);
    const output = new Uint8Array(
      centralOffset + centralRecord.byteLength + eocdBytes.byteLength
    );
    output.set(built.value.subarray(0, dataEnd), 0);
    const view = new DataView(output.buffer);
    view.setUint32(dataEnd, 0x08_07_4b_50, true);
    view.setUint32(dataEnd + 4, entry.crc32, true);
    view.setUint32(dataEnd + 8, entry.compressedSize, true);
    view.setUint32(dataEnd + 12, 0x02_01_4b_50, true);
    output.set(centralRecord, centralOffset);
    view.setUint16(entry.localHeaderOffset + 6, entry.flags | 0x00_08, true);
    view.setUint16(centralOffset + 8, entry.flags | 0x00_08, true);
    view.setUint32(centralOffset + 24, 0x02_01_4b_50, true);
    const eocdStart = centralOffset + centralRecord.byteLength;
    output.set(eocdBytes, eocdStart);
    view.setUint32(eocdStart + 16, centralOffset, true);
    const rejected = parseZip(output);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe('ZIP_INVALID');
      expect(rejected.error.message).toMatch(/overlap/i);
    }
  });

  test('parses a consistent ZIP64 extra field and rejects an inconsistent one', () => {
    const built = buildZip([
      {name: 'one.txt', data: encoder.encode('one'), method: 'stored'},
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const baseline = parseOrThrow(built.value).entries[0]!;
    const validPayload = new Uint8Array(8);
    new DataView(validPayload.buffer).setBigUint64(
      0,
      BigInt(baseline.localHeaderOffset),
      true
    );
    const valid = parseZip(
      replaceLocalOffsetWithZip64Extra(built.value, validPayload)
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.usesZip64).toBe(true);
      expect(valid.value.entries[0]!.localHeaderOffset).toBe(
        baseline.localHeaderOffset
      );
      const read = readZipEntry(valid.value, valid.value.entries[0]!);
      expect(read.ok).toBe(true);
      expect(rewriteZipEntries(valid.value, new Map()).ok).toBe(false);
    }
    const wrongPayload = new Uint8Array(8);
    new DataView(wrongPayload.buffer).setBigUint64(
      0,
      BigInt(baseline.localHeaderOffset + 1),
      true
    );
    expect(
      parseZip(replaceLocalOffsetWithZip64Extra(built.value, wrongPayload))
    ).toMatchObject({ok: false, error: {code: 'ZIP_INVALID'}});
    expect(
      parseZip(
        replaceLocalOffsetWithZip64Extra(
          built.value,
          validPayload.subarray(0, 4)
        )
      )
    ).toMatchObject({ok: false, error: {code: 'ZIP_INVALID'}});
  });

  test('rejects deflate output beyond the declared uncompressed size', () => {
    const content = new Uint8Array(100).fill(7);
    const built = buildZip([
      {name: 'bomb.bin', data: content, method: 'deflate'},
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseOrThrow(built.value);
    const entry = parsed.entries[0]!;
    const truncated = built.value.slice();
    const view = new DataView(truncated.buffer);
    view.setUint32(entry.localHeaderOffset + 22, 10, true);
    view.setUint32(entry.centralDirectoryOffset + 24, 10, true);
    const archive = parseOrThrow(truncated);
    expect(readZipEntry(archive, archive.entries[0]!)).toMatchObject({
      ok: false,
      error: {code: 'ZIP_INVALID'},
    });
  });

  test('rejects a 65,535 entry build instead of writing ZIP64 sentinels', () => {
    const entries = Array.from({length: 0xff_ff}, (_, index) => ({
      name: `entry-${index}`,
      data: new Uint8Array(),
      method: 'stored' as const,
    }));
    expect(buildZip(entries)).toMatchObject({
      ok: false,
      error: {code: 'UNSUPPORTED_FEATURE'},
    });
  });

  test('returns LIMIT_EXCEEDED when building or rewriting crosses maxOutputBytes', () => {
    const entries = [
      {name: 'a.txt', data: encoder.encode('one'), method: 'stored' as const},
      {name: 'b.txt', data: encoder.encode('two'), method: 'stored' as const},
    ];
    const built = buildZip(entries);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    expect(
      buildZip(entries, {
        ...DEFAULT_LIMITS,
        maxOutputBytes: built.value.byteLength - 1,
      })
    ).toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    expect(
      buildZip(entries, {
        ...DEFAULT_LIMITS,
        maxOutputBytes: built.value.byteLength,
      }).ok
    ).toBe(true);
    const archive = parseOrThrow(built.value);
    const full = rewriteZipEntries(archive, new Map());
    expect(full.ok).toBe(true);
    if (!full.ok) {
      return;
    }
    for (
      let limit = archive.centralDirectoryOffset;
      limit < full.value.byteLength;
      limit += 1
    ) {
      expect(
        rewriteZipEntries(archive, new Map(), {
          ...DEFAULT_LIMITS,
          maxOutputBytes: limit,
        })
      ).toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
    }
    expect(
      rewriteZipEntries(archive, new Map(), {
        ...DEFAULT_LIMITS,
        maxOutputBytes: full.value.byteLength,
      }).ok
    ).toBe(true);
  });
});

describe('OPC names, content types and relationships', () => {
  test('maps logical and ZIP part names in both directions', () => {
    expect(mapLogicalPartNameToZipName('/word/document.xml')).toEqual({
      ok: true,
      value: 'word/document.xml',
    });
    expect(mapLogicalPartNameToZipName('/ma/你好.xml')).toEqual({
      ok: true,
      value: 'ma/%E4%BD%A0%E5%A5%BD.xml',
    });
    expect(mapZipNameToLogicalPartName('ma/%E4%BD%A0%E5%A5%BD.xml')).toEqual({
      ok: true,
      value: '/ma/你好.xml',
    });
    expect(mapLogicalPartNameToZipName('missing-slash').ok).toBe(false);
    expect(mapLogicalPartNameToZipName('/a/../b.xml').ok).toBe(false);
    expect(mapZipNameToLogicalPartName('a%2Fb.xml').ok).toBe(false);
    expect(mapZipNameToLogicalPartName('/absolute.xml').ok).toBe(false);
  });

  test('rejects duplicate, case, normalization, derivation and mapping collisions', () => {
    const collision = {
      ok: false,
      error: {code: 'OPC_PART_NAME_COLLISION'},
    };
    expect(
      checkOpcPartNames(['/word/document.xml', '/docProps/core.xml']).ok
    ).toBe(true);
    expect(
      checkOpcPartNames(['/word/document.xml', '/Word/Document.xml'])
    ).toMatchObject(collision);
    expect(checkOpcPartNames(['/ma/é.xml', '/ma/e\u0301.xml'])).toMatchObject(
      collision
    );
    expect(checkOpcPartNames(['/a.xml', '/a.xml'])).toMatchObject(collision);
    expect(checkOpcPartNames(['/a', '/a/b'])).toMatchObject(collision);
    expect(checkOpcPartNames(['/é', '/e\u0301/a'])).toMatchObject(collision);
    expect(checkOpcPartNames(['/ma/ß.xml', '/ma/ss.xml'])).toMatchObject(
      collision
    );
    expect(checkOpcPartNames(['/ma/é.xml', '/ma/%C3%A9.xml'])).toMatchObject(
      collision
    );
    expect(checkOpcPartNames(['/a', '/ab/c']).ok).toBe(true);
    expect(checkOpcPartNames(['/ma/ı.xml', '/ma/i.xml']).ok).toBe(true);
    expect(
      mapOpcPartNamesToZipNames(['/word/document.xml', '/ma/你好.xml'])
    ).toEqual({
      ok: true,
      value: ['word/document.xml', 'ma/%E4%BD%A0%E5%A5%BD.xml'],
    });
    expect(mapOpcPartNamesToZipNames(['/a', '/a/b'])).toMatchObject(collision);
  });

  test('resolves content types by override and default extension', () => {
    const xml = encoder.encode(
      `<Types xmlns="${CONTENT_TYPES_NAMESPACE}"><Default Extension="xml" ContentType="application/xml"/><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
    );
    const parsed = parseContentTypes(xml);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(contentTypeForPart(parsed.value, '/word/document.xml')).toBe(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'
      );
      expect(contentTypeForPart(parsed.value, '/word/styles.xml')).toBe(
        'application/xml'
      );
      expect(
        contentTypeForPart(parsed.value, '/word/_rels/document.xml.rels')
      ).toBe('application/vnd.openxmlformats-package.relationships+xml');
      expect(
        contentTypeForPart(parsed.value, '/media/image.png')
      ).toBeUndefined();
    }
    expect(parseContentTypes(encoder.encode('<Types/>')).ok).toBe(false);
    expect(
      parseContentTypes(
        encoder.encode(
          `<Types xmlns="${CONTENT_TYPES_NAMESPACE}"><Override PartName="word/document.xml" ContentType="application/xml"/></Types>`
        )
      ).ok
    ).toBe(false);
  });

  test('resolves Internal targets, accepts External targets and rejects escapes', () => {
    const xml = encoder.encode(
      `<Relationships xmlns="${RELATIONSHIPS_NAMESPACE}"><Relationship Id="rId1" Type="urn:style" Target="styles.xml"/><Relationship Id="rId2" Type="urn:core" Target="../docProps/core.xml"/><Relationship Id="rId3" Type="urn:image" Target="/media/image.png"/><Relationship Id="rId4" Type="urn:link" Target="https://example.invalid/a" TargetMode="External"/><Relationship Id="rId5" Type="urn:dot" Target="./sub/../styles.xml"/><Relationship Id="rId6" Type="urn:unicode" Target="%E4%BD%A0%E5%A5%BD.xml"/><Relationship Id="rId7" Type="urn:encoded" Target="%25E4%25BD%25A0%25E5%25A5%25BD.xml"/></Relationships>`
    );
    const parsed = parseRelationships(xml, '/word/document.xml');
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(
        parsed.value.map((relationship) => [
          relationship.id,
          relationship.external,
          relationship.resolvedTarget,
        ])
      ).toEqual([
        ['rId1', false, '/word/styles.xml'],
        ['rId2', false, '/docProps/core.xml'],
        ['rId3', false, '/media/image.png'],
        ['rId4', true, undefined],
        ['rId5', false, '/word/styles.xml'],
        ['rId6', false, '/word/你好.xml'],
        ['rId7', false, '/word/%E4%BD%A0%E5%A5%BD.xml'],
      ]);
      expect(parsed.value[3]!.target).toBe('https://example.invalid/a');
    }
    for (const target of [
      '..%2Fsecret',
      '../../secret',
      '%2e%2e/secret',
      'a%2Fb',
      'a%5Cb',
      'a?x=1',
    ]) {
      const bad = encoder.encode(
        `<Relationships xmlns="${RELATIONSHIPS_NAMESPACE}"><Relationship Id="rId1" Type="urn:x" Target="${target}"/></Relationships>`
      );
      expect(parseRelationships(bad, '/word/document.xml').ok).toBe(false);
    }
    expect(
      parseRelationships(
        encoder.encode('<Relationships/>'),
        '/word/document.xml'
      ).ok
    ).toBe(false);
    expect(encodeUtf8('x').byteLength).toBe(1);
  });

  test('edits one relationship attribute in place and reports it', () => {
    const source = encoder.encode(
      `<Relationships xmlns="${RELATIONSHIPS_NAMESPACE}">\r\n  <Relationship Id="rId1" Type="urn:style" Target="styles.xml"/>\r\n  <Relationship Id="rId2" Type="urn:doc" Target="document.xml"/>\r\n</Relationships>`
    );
    const edited = editOpcXmlAttribute(source, {
      element: 'Relationship',
      match: {Id: 'rId2'},
      attribute: 'Target',
      value: 'renamed.xml',
    });
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    expect(edited.value.report).toEqual({
      part: 'relationships',
      element: 'Relationship',
      identity: {Id: 'rId2'},
      attribute: 'Target',
      previousValue: 'document.xml',
      value: 'renamed.xml',
    });
    expect(decoder.decode(edited.value.bytes)).toBe(
      `<Relationships xmlns="${RELATIONSHIPS_NAMESPACE}">\r\n  <Relationship Id="rId1" Type="urn:style" Target="styles.xml"/>\r\n  <Relationship Id="rId2" Type="urn:doc" Target="renamed.xml"/>\r\n</Relationships>`
    );
    const reparsed = parseRelationships(
      edited.value.bytes,
      '/word/document.xml'
    );
    expect(reparsed.ok).toBe(true);
    if (reparsed.ok) {
      expect(
        reparsed.value.map((relationship) => [
          relationship.id,
          relationship.resolvedTarget,
        ])
      ).toEqual([
        ['rId1', '/word/styles.xml'],
        ['rId2', '/word/renamed.xml'],
      ]);
    }
    const unchanged = editOpcXmlAttribute(edited.value.bytes, {
      element: 'Relationship',
      match: {Id: 'rId2'},
      attribute: 'Target',
      value: 'renamed.xml',
    });
    expect(unchanged.ok).toBe(true);
    if (unchanged.ok) {
      expect(unchanged.value.report).toBeNull();
      expect(unchanged.value.bytes).toEqual(edited.value.bytes);
    }
    expect(
      editOpcXmlAttribute(source, {
        element: 'Relationship',
        match: {Id: 'missing'},
        attribute: 'Target',
        value: 'x.xml',
      })
    ).toMatchObject({ok: false, error: {code: 'OPC_EDIT_INVALID'}});
    const escaped = editOpcXmlAttribute(source, {
      element: 'Relationship',
      match: {Id: 'rId1'},
      attribute: 'Target',
      value: 'media/a&b.xml',
    });
    expect(escaped.ok).toBe(true);
    if (escaped.ok) {
      expect(decoder.decode(escaped.value.bytes)).toContain(
        'Target="media/a&amp;b.xml"'
      );
      const escapedParsed = parseRelationships(
        escaped.value.bytes,
        '/word/document.xml'
      );
      expect(escapedParsed.ok && escapedParsed.value[0]!.resolvedTarget).toBe(
        '/word/media/a&b.xml'
      );
    }
  });

  test('edits one content-type attribute in place and reports it', () => {
    const source = encoder.encode(
      `<Types xmlns="${CONTENT_TYPES_NAMESPACE}">\n  <Default Extension="xml" ContentType="application/xml"/>\n  <Override PartName="/word/document.xml" ContentType="application/vnd.example.document"/>\n  <Override PartName="/docProps/core.xml" ContentType="application/vnd.example.core"/>\n</Types>`
    );
    const edited = editOpcXmlAttribute(source, {
      element: 'Override',
      match: {PartName: '/docProps/core.xml'},
      attribute: 'ContentType',
      value: 'application/vnd.example.updated',
    });
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    expect(edited.value.report).toEqual({
      part: 'content-types',
      element: 'Override',
      identity: {PartName: '/docProps/core.xml'},
      attribute: 'ContentType',
      previousValue: 'application/vnd.example.core',
      value: 'application/vnd.example.updated',
    });
    expect(decoder.decode(edited.value.bytes)).toBe(
      `<Types xmlns="${CONTENT_TYPES_NAMESPACE}">\n  <Default Extension="xml" ContentType="application/xml"/>\n  <Override PartName="/word/document.xml" ContentType="application/vnd.example.document"/>\n  <Override PartName="/docProps/core.xml" ContentType="application/vnd.example.updated"/>\n</Types>`
    );
    const parsed = parseContentTypes(edited.value.bytes);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(contentTypeForPart(parsed.value, '/docProps/core.xml')).toBe(
        'application/vnd.example.updated'
      );
      expect(contentTypeForPart(parsed.value, '/word/document.xml')).toBe(
        'application/vnd.example.document'
      );
      expect(contentTypeForPart(parsed.value, '/word/styles.xml')).toBe(
        'application/xml'
      );
    }
  });

  test('traverses relationship cycles once and never reads External targets', () => {
    const parts = new Map<string, Uint8Array>([
      [
        '/_rels/.rels',
        encoder.encode(
          `<Relationships xmlns="${RELATIONSHIPS_NAMESPACE}"><Relationship Id="rootDocument" Type="urn:officeDocument" Target="word/document.xml"/><Relationship Id="rootLink" Type="urn:link" Target="https://example.invalid/a" TargetMode="External"/></Relationships>`
        ),
      ],
      [
        '/word/_rels/document.xml.rels',
        encoder.encode(
          `<Relationships xmlns="${RELATIONSHIPS_NAMESPACE}"><Relationship Id="documentStyles" Type="urn:styles" Target="styles.xml"/><Relationship Id="documentSelf" Type="urn:self" Target="document.xml"/></Relationships>`
        ),
      ],
      [
        '/word/_rels/styles.xml.rels',
        encoder.encode(
          `<Relationships xmlns="${RELATIONSHIPS_NAMESPACE}"><Relationship Id="stylesDocument" Type="urn:document" Target="document.xml"/></Relationships>`
        ),
      ],
    ]);
    const requested: Array<string> = [];
    const traversal = traverseOpcRelationships((logicalPartName) => {
      requested.push(logicalPartName);
      return {ok: true, value: parts.get(logicalPartName)};
    });
    expect(traversal.ok).toBe(true);
    if (!traversal.ok) {
      return;
    }
    expect(requested).toEqual([
      '/_rels/.rels',
      '/word/_rels/document.xml.rels',
      '/word/_rels/styles.xml.rels',
    ]);
    expect(traversal.value.visitedParts).toEqual([
      '/',
      '/word/document.xml',
      '/word/styles.xml',
    ]);
    expect(
      traversal.value.relationships.map((relationship) => [
        relationship.id,
        relationship.external,
        relationship.resolvedTarget,
      ])
    ).toEqual([
      ['rootDocument', false, '/word/document.xml'],
      ['rootLink', true, undefined],
      ['documentStyles', false, '/word/styles.xml'],
      ['documentSelf', false, '/word/document.xml'],
      ['stylesDocument', false, '/word/document.xml'],
    ]);
    expect(relationshipsPartNameFor('/')).toEqual({
      ok: true,
      value: '/_rels/.rels',
    });
    expect(relationshipsPartNameFor('/word/document.xml')).toEqual({
      ok: true,
      value: '/word/_rels/document.xml.rels',
    });
    expect(relationshipsPartNameFor('/document.xml')).toEqual({
      ok: true,
      value: '/_rels/document.xml.rels',
    });
    expect(
      traverseOpcRelationships(
        (logicalPartName) => {
          requested.push(logicalPartName);
          return {ok: true, value: parts.get(logicalPartName)};
        },
        '/',
        {...DEFAULT_LIMITS, maxContainerEntries: 1}
      )
    ).toMatchObject({ok: false, error: {code: 'LIMIT_EXCEEDED'}});
  });
});
