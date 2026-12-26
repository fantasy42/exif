import {describe, expect, test} from 'vite-plus/test';
import {
  escapeXmlAttribute,
  escapeXmlText,
  parseXml,
  replaceXmlStringRange,
  xmlTextContent,
} from '../../src/codecs/xml.ts';
import {
  RDF_NAMESPACE,
  XMP_META_NAMESPACE,
  buildXmpPacket,
  getXmpProperty,
  parseXmp,
  reassembleExtendedXmp,
  replaceXmpLeafText,
  splitExtendedXmp,
  xmpValueLeaves,
} from '../../src/codecs/xmp.ts';
import {decodeUtf8, encodeUtf16} from '../../src/core/values.ts';
import {DEFAULT_LIMITS} from '../../src/core/limits.ts';

const encoder = new TextEncoder();

function utf16Bom(text: string, little: boolean): Uint8Array {
  const bom = little ? [0xff, 0xfe] : [0xfe, 0xff];
  const body = encodeUtf16(text, little);
  const output = new Uint8Array(bom.length + body.length);
  output.set(bom, 0);
  output.set(body, bom.length);
  return output;
}

describe('XML enums and lossless ranges', () => {
  test('reads namespaces, attributes, entities and exact element ranges', () => {
    const text =
      '<?xml version="1.0" encoding="UTF-8"?><r:root xmlns:r="urn:root" xmlns="urn:default" a="1 &amp; 2"><child xml:lang="en">A &lt; B</child><!--keep--><![CDATA[X < Y]]></r:root>';
    const parsed = parseXml(encoder.encode(text));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value.root.namespaceUri).toBe('urn:root');
    expect(
      parsed.value.root.attributes.find((attribute) => attribute.qname === 'a')
    ).toMatchObject({
      qname: 'a',
      namespaceUri: '',
      value: '1 & 2',
    });
    const child = parsed.value.root.children[0]!;
    expect(child.namespaceUri).toBe('urn:default');
    expect(xmlTextContent(child, parsed.value)).toEqual({
      ok: true,
      value: 'A < B',
    });
    const edited = replaceXmlStringRange(
      parsed.value,
      child.textSegments[0]!.start,
      child.textSegments[0]!.end,
      escapeXmlText('New & <text>')
    );
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    const reparsed = parseXml(edited.value);
    expect(
      reparsed.ok &&
        xmlTextContent(reparsed.value.root.children[0]!, reparsed.value)
    ).toEqual({
      ok: true,
      value: 'New & <text>',
    });
  });

  test('honours UTF-16 BOMs and re-encodes edits in the same UTF-16 form', () => {
    for (const little of [true, false]) {
      const bytes = utf16Bom(
        '<?xml version="1.0" encoding="UTF-16"?><root xmlns="urn:x">你好</root>',
        little
      );
      const parsed = parseXml(bytes);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) {
        continue;
      }
      expect(parsed.value.encoding.name).toBe(little ? 'utf16le' : 'utf16be');
      expect(parsed.value.encoding.hasBom).toBe(true);
      const edit = replaceXmlStringRange(
        parsed.value,
        parsed.value.root.textSegments[0]!.start,
        parsed.value.root.textSegments[0]!.end,
        '世界'
      );
      expect(edit.ok).toBe(true);
      if (edit.ok) {
        expect(edit.value[0]).toBe(little ? 0xff : 0xfe);
        expect(edit.value[1]).toBe(little ? 0xfe : 0xff);
        const reparsed = parseXml(edit.value);
        expect(
          reparsed.ok && xmlTextContent(reparsed.value.root, reparsed.value)
        ).toEqual({
          ok: true,
          value: '世界',
        });
      }
    }
  });

  test('rejects DTDs, undeclared prefixes, malformed depth and XML declaration conflicts', () => {
    const dtd = encoder.encode(
      '<!DOCTYPE root [<!ENTITY x "x">]><root>&x;</root>'
    );
    expect(parseXml(dtd)).toMatchObject({
      ok: false,
      error: {code: 'XML_DTD_FORBIDDEN'},
    });
    expect(parseXml(encoder.encode('<p:root/>')).ok).toBe(false);
    expect(parseXml(encoder.encode('<root><a></root>')).ok).toBe(false);
    const deep = encoder.encode('<a><b><c/></b></a>');
    expect(parseXml(deep, {...DEFAULT_LIMITS, maxXmlDepth: 2})).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    const conflict = encoder.encode(
      '<?xml version="1.0" encoding="UTF-16"?><root/>'
    );
    expect(parseXml(conflict)).toMatchObject({
      ok: false,
      error: {code: 'XML_ENCODING_INVALID'},
    });
    expect(parseXml(encoder.encode('<root>&unknown;</root>')).ok).toBe(false);
    expect(escapeXmlAttribute('a"b&c') === 'a&quot;b&amp;c').toBe(true);
  });
});

describe('XMP packets and range edits', () => {
  const built = buildXmpPacket([
    {
      prefix: 'tiff',
      namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
      localName: 'Make',
      kind: 'simple',
      text: 'OldCamera',
    },
    {
      prefix: 'dc',
      namespaceUri: 'http://purl.org/dc/elements/1.1/',
      localName: 'title',
      kind: 'alt',
      items: [
        {text: 'Hello', lang: 'en'},
        {text: 'Bonjour', lang: 'fr'},
      ],
    },
    {
      prefix: 'dc',
      namespaceUri: 'http://purl.org/dc/elements/1.1/',
      localName: 'creator',
      kind: 'seq',
      items: [{text: 'A'}, {text: 'B'}],
    },
    {
      prefix: 'pdf',
      namespaceUri: 'http://ns.adobe.com/pdf/1.3/',
      localName: 'Keywords',
      kind: 'bag',
      items: [{text: 'one'}, {text: 'two'}],
    },
  ]);

  test('builds and parses simple, alt, seq and bag properties', () => {
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseXmp(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const make = getXmpProperty(
      parsed.value,
      'http://ns.adobe.com/tiff/1.0/',
      'Make'
    );
    expect(make?.value.kind).toBe('simple');
    expect(make?.value.text).toBe('OldCamera');
    const title = getXmpProperty(
      parsed.value,
      'http://purl.org/dc/elements/1.1/',
      'title'
    );
    expect(title?.value.kind).toBe('alt');
    expect(
      title?.value.children?.map((item) => [item.lang, item.text])
    ).toEqual([
      ['en', 'Hello'],
      ['fr', 'Bonjour'],
    ]);
    const creator = getXmpProperty(
      parsed.value,
      'http://purl.org/dc/elements/1.1/',
      'creator'
    );
    expect(creator?.value.kind).toBe('seq');
    expect(creator?.value.children?.map((item) => item.text)).toEqual([
      'A',
      'B',
    ]);
    expect(xmpValueLeaves(title!.value)).toHaveLength(2);
  });

  test('replaces one leaf and keeps the other bytes, languages and properties', () => {
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const parsed = parseXmp(built.value);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const title = getXmpProperty(
      parsed.value,
      'http://purl.org/dc/elements/1.1/',
      'title'
    )!;
    const fr = title.value.children!.find((child) => child.lang === 'fr')!;
    const edited = replaceXmpLeafText(parsed.value, fr, 'Salut & <amis>');
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    const beforeText = decodeUtf8(built.value);
    const afterText = decodeUtf8(edited.value);
    expect(beforeText.ok && afterText.ok).toBe(true);
    if (beforeText.ok && afterText.ok) {
      expect(afterText.value).toContain('xml:lang="en">Hello</rdf:li>');
      expect(afterText.value).toContain(
        'xml:lang="fr">Salut &amp; &lt;amis&gt;</rdf:li>'
      );
      expect(afterText.value).toContain('<tiff:Make>OldCamera</tiff:Make>');
      expect(
        afterText.value.replace('Salut &amp; &lt;amis&gt;', 'Bonjour')
      ).toBe(beforeText.value);
    }
    const reparsed = parseXmp(edited.value);
    expect(reparsed.ok).toBe(true);
    if (reparsed.ok) {
      const newTitle = getXmpProperty(
        reparsed.value,
        'http://purl.org/dc/elements/1.1/',
        'title'
      )!;
      expect(newTitle.value.children?.map((item) => item.text)).toEqual([
        'Hello',
        'Salut & <amis>',
      ]);
    }
  });

  test('parses and edits attribute form, empty elements and CDATA leaves', () => {
    const attributeXml = encoder.encode(
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns:xmp="${XMP_META_NAMESPACE}"><rdf:Description xmp:CreatorTool="Old Tool" rdf:about=""><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">Title</dc:title></rdf:Description></rdf:RDF>`
    );
    const parsed = parseXmp(attributeXml);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const tool = getXmpProperty(
        parsed.value,
        XMP_META_NAMESPACE,
        'CreatorTool'
      );
      expect(tool?.form).toBe('attribute');
      expect(tool?.value.text).toBe('Old Tool');
      const edited = replaceXmpLeafText(
        parsed.value,
        tool!.value,
        'New "Tool"'
      );
      expect(edited.ok).toBe(true);
      if (edited.ok) {
        const text = decodeUtf8(edited.value);
        expect(
          text.ok &&
            text.value.includes('xmp:CreatorTool="New &quot;Tool&quot;"')
        ).toBe(true);
      }
    }
    const emptyXml = encoder.encode(
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns:exif="http://ns.adobe.com/exif/1.0/"><rdf:Description rdf:about=""><exif:UserComment/></rdf:Description></rdf:RDF>`
    );
    const empty = parseXmp(emptyXml);
    expect(empty.ok).toBe(true);
    if (empty.ok) {
      const leaf = getXmpProperty(
        empty.value,
        'http://ns.adobe.com/exif/1.0/',
        'UserComment'
      )!;
      expect(leaf.value.text).toBe('');
      const edited = replaceXmpLeafText(empty.value, leaf.value, 'New text');
      expect(edited.ok).toBe(true);
      if (edited.ok) {
        const reparsed = parseXmp(edited.value);
        expect(reparsed.ok).toBe(true);
        if (reparsed.ok) {
          expect(
            getXmpProperty(
              reparsed.value,
              'http://ns.adobe.com/exif/1.0/',
              'UserComment'
            )?.value.text
          ).toBe('New text');
        }
      }
    }
    const cdataXml = encoder.encode(
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns:tiff="http://ns.adobe.com/tiff/1.0/"><rdf:Description rdf:about=""><tiff:Software><![CDATA[Old & Tool]]></tiff:Software></rdf:Description></rdf:RDF>`
    );
    const cdata = parseXmp(cdataXml);
    expect(cdata.ok).toBe(true);
    if (cdata.ok) {
      const leaf = getXmpProperty(
        cdata.value,
        'http://ns.adobe.com/tiff/1.0/',
        'Software'
      )!;
      expect(leaf.value.text).toBe('Old & Tool');
      const edited = replaceXmpLeafText(cdata.value, leaf.value, 'New <Tool>');
      expect(edited.ok).toBe(true);
      if (edited.ok) {
        const reparsed = parseXmp(edited.value);
        expect(
          reparsed.ok &&
            getXmpProperty(
              reparsed.value,
              'http://ns.adobe.com/tiff/1.0/',
              'Software'
            )?.value.text
        ).toBe('New <Tool>');
      }
    }
  });

  test('reassembles and splits extended XMP chunks with consistency checks', () => {
    const packet = encoder.encode('<?xpacket begin="x"?>extended packet data');
    const split = splitExtendedXmp(
      '0123456789abcdef0123456789abcdef',
      packet,
      10
    );
    expect(split.ok).toBe(true);
    if (!split.ok) {
      return;
    }
    expect(split.value.length).toBeGreaterThan(1);
    const assembled = reassembleExtendedXmp(split.value);
    expect(assembled.ok && decodeUtf8(assembled.value)).toEqual(
      decodeUtf8(packet)
    );
    const tampered = split.value.map((chunk, index) =>
      index === 0 ? {...chunk, offset: 1} : chunk
    );
    expect(reassembleExtendedXmp(tampered).ok).toBe(false);
    expect(reassembleExtendedXmp(split.value.slice(0, 1)).ok).toBe(false);
  });
});
