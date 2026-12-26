import {describe, expect, test} from 'vite-plus/test';
import {
  buildZip,
  crc32,
  parseZip,
  readZipEntry,
  rewriteZipEntries,
} from '../../src/codecs/zip.ts';
import {
  CONTENT_TYPES_NAMESPACE,
  contentTypeForPart,
  checkOpcPartNames,
  mapLogicalPartNameToZipName,
  mapZipNameToLogicalPartName,
  parseContentTypes,
  parseRelationships,
  RELATIONSHIPS_NAMESPACE,
} from '../../src/codecs/opc.ts';
import {encodeUtf8} from '../../src/core/values.ts';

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

  test('rejects case, normalization and mapping collisions', () => {
    expect(
      checkOpcPartNames(['/word/document.xml', '/docProps/core.xml']).ok
    ).toBe(true);
    expect(
      checkOpcPartNames(['/word/document.xml', '/Word/Document.xml'])
    ).toMatchObject({
      ok: false,
      error: {code: 'OPC_PART_NAME_COLLISION'},
    });
    expect(checkOpcPartNames(['/ma/é.xml', '/ma/e\u0301.xml'])).toMatchObject({
      ok: false,
      error: {code: 'OPC_PART_NAME_COLLISION'},
    });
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
      `<Relationships xmlns="${RELATIONSHIPS_NAMESPACE}"><Relationship Id="rId1" Type="urn:style" Target="styles.xml"/><Relationship Id="rId2" Type="urn:core" Target="../docProps/core.xml"/><Relationship Id="rId3" Type="urn:image" Target="/media/image.png"/><Relationship Id="rId4" Type="urn:link" Target="https://example.invalid/a" TargetMode="External"/><Relationship Id="rId5" Type="urn:dot" Target="./sub/../styles.xml"/></Relationships>`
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
});
