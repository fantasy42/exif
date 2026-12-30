import {describe, expect, test} from 'vite-plus/test';

import {
  escapeXmlAttribute,
  escapeXmlText,
  parseXml,
  replaceXmlStringRange,
  xmlTextContent,
} from '../../src/codecs/xml/index.ts';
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
} from '../../src/codecs/xmp/index.ts';
import {DEFAULT_LIMITS} from '../../src/core/primitives/limits.ts';
import {decodeUtf8, encodeUtf16} from '../../src/core/values/index.ts';

const encoder = new TextEncoder();

function utf16Bom(text: string, little: boolean): Uint8Array {
  const bom = little ? [0xff, 0xfe] : [0xfe, 0xff];
  const body = encodeUtf16(text, little);
  const output = new Uint8Array(bom.length + body.length);
  output.set(bom, 0);
  output.set(body, bom.length);
  return output;
}

function utf8WithBom(text: string): Uint8Array {
  const body = encoder.encode(text);
  const output = new Uint8Array(body.length + 3);
  output.set([0xef, 0xbb, 0xbf], 0);
  output.set(body, 3);
  return output;
}

describe('XML enums and lossless ranges', () => {
  test('reads namespaces, attributes, entities and exact element ranges', () => {
    const text = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<?keep this?>',
      '<!--top-->',
      '<r:root xmlns:r="urn:root" xmlns="urn:default" a="1 &amp; 2" b=\'single "quoted"\'>',
      '  <child xml:lang="en">A &lt; B<![CDATA[X < Y]]></child>',
      '  <!--keep-->',
      '  <empty />',
      '</r:root>',
    ].join('\n');
    const source = encoder.encode(text);
    const snapshot = source.slice();
    const parsed = parseXml(source);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const root = parsed.value.root;
    const rootStart = text.indexOf('<r:root');
    const rootEndTag = text.indexOf('</r:root>');
    const rootStartTagEnd = text.indexOf('>', rootStart) + 1;
    expect({
      start: root.start,
      end: root.end,
      startTagEnd: root.startTagEnd,
      endTagStart: root.endTagStart,
      contentStart: root.contentStart,
      contentEnd: root.contentEnd,
      selfClosing: root.selfClosing,
      depth: root.depth,
      qname: root.qname,
      prefix: root.prefix,
      localName: root.localName,
      namespaceUri: root.namespaceUri,
    }).toEqual({
      start: rootStart,
      end: rootEndTag + '</r:root>'.length,
      startTagEnd: rootStartTagEnd,
      endTagStart: rootEndTag,
      contentStart: rootStartTagEnd,
      contentEnd: rootEndTag,
      selfClosing: false,
      depth: 0,
      qname: 'r:root',
      prefix: 'r',
      localName: 'root',
      namespaceUri: 'urn:root',
    });

    const child = root.children[0]!;
    const childStart = text.indexOf('<child');
    const childEndTag = text.indexOf('</child>');
    const childStartTagEnd = text.indexOf('>', childStart) + 1;
    expect({
      start: child.start,
      end: child.end,
      startTagEnd: child.startTagEnd,
      endTagStart: child.endTagStart,
      contentStart: child.contentStart,
      contentEnd: child.contentEnd,
      selfClosing: child.selfClosing,
      depth: child.depth,
      localName: child.localName,
      namespaceUri: child.namespaceUri,
    }).toEqual({
      start: childStart,
      end: childEndTag + '</child>'.length,
      startTagEnd: childStartTagEnd,
      endTagStart: childEndTag,
      contentStart: childStartTagEnd,
      contentEnd: childEndTag,
      selfClosing: false,
      depth: 1,
      localName: 'child',
      namespaceUri: 'urn:default',
    });

    const empty = root.children[1]!;
    expect(empty.selfClosing).toBe(true);
    expect(empty.start).toBe(text.indexOf('<empty />'));
    expect(empty.end).toBe(empty.start + '<empty />'.length);
    expect(empty.startTagEnd).toBe(empty.end);
    expect(empty.endTagStart).toBe(empty.end);
    expect(empty.contentStart).toBe(empty.end);
    expect(empty.contentEnd).toBe(empty.end);
    expect(empty.depth).toBe(1);

    const attributeA = root.attributes.find(
      (attribute) => attribute.qname === 'a'
    )!;
    const attributeAStart = text.indexOf('a="1 &amp; 2"');
    expect(attributeA).toMatchObject({
      qname: 'a',
      namespaceUri: '',
      localName: 'a',
      value: '1 & 2',
      quote: '"',
      start: attributeAStart,
      end: attributeAStart + 'a="1 &amp; 2"'.length,
      valueStart: attributeAStart + 'a="'.length,
      valueEnd: attributeAStart + 'a="1 &amp; 2'.length,
    });
    const attributeB = root.attributes.find(
      (attribute) => attribute.qname === 'b'
    )!;
    const attributeBStart = text.indexOf('b=\'single "quoted"\'');
    expect(attributeB).toMatchObject({
      qname: 'b',
      namespaceUri: '',
      localName: 'b',
      value: 'single "quoted"',
      quote: "'",
      start: attributeBStart,
      end: attributeBStart + 'b=\'single "quoted"\''.length,
      valueStart: attributeBStart + "b='".length,
      valueEnd: attributeBStart + 'b=\'single "quoted"'.length,
    });
    const language = child.attributes[0]!;
    const languageStart = text.indexOf('xml:lang="en"', child.start);
    expect(language).toMatchObject({
      qname: 'xml:lang',
      prefix: 'xml',
      localName: 'lang',
      namespaceUri: 'http://www.w3.org/XML/1998/namespace',
      value: 'en',
      quote: '"',
      start: languageStart,
      end: languageStart + 'xml:lang="en"'.length,
      valueStart: languageStart + 'xml:lang="'.length,
      valueEnd: languageStart + 'xml:lang="en'.length,
    });

    expect(xmlTextContent(child, parsed.value)).toEqual({
      ok: true,
      value: 'A < BX < Y',
    });

    const segment = child.textSegments[0]!;
    expect(parsed.value.text.slice(segment.start, segment.end)).toBe(
      'A &lt; B'
    );
    const replacement = escapeXmlText('New & <text>');
    const edited = replaceXmlStringRange(
      parsed.value,
      segment.start,
      segment.end,
      replacement
    );
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    const expectedText =
      text.slice(0, segment.start) + replacement + text.slice(segment.end);
    const reparsed = parseXml(edited.value);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) {
      return;
    }
    expect(reparsed.value.text).toBe(expectedText);
    expect(reparsed.value.text).toContain('<?keep this?>');
    expect(reparsed.value.text).toContain('<!--top-->');
    expect(reparsed.value.text).toContain('<!--keep-->');
    expect(reparsed.value.text).toContain('b=\'single "quoted"\'');
    expect(reparsed.value.text).toContain('  <child xml:lang="en">');
    expect(reparsed.value.text).toContain('<![CDATA[X < Y]]>');
    expect(
      xmlTextContent(reparsed.value.root.children[0]!, reparsed.value)
    ).toEqual({
      ok: true,
      value: 'New & <text>X < Y',
    });

    const attributeText = escapeXmlAttribute('It"\'s & more', "'");
    const editedAttribute = replaceXmlStringRange(
      parsed.value,
      attributeB.valueStart,
      attributeB.valueEnd,
      attributeText
    );
    expect(editedAttribute.ok).toBe(true);
    if (!editedAttribute.ok) {
      return;
    }
    const reparsedAttribute = parseXml(editedAttribute.value);
    expect(reparsedAttribute.ok).toBe(true);
    if (!reparsedAttribute.ok) {
      return;
    }
    const editedB = reparsedAttribute.value.root.attributes.find(
      (attribute) => attribute.qname === 'b'
    )!;
    expect(editedB.quote).toBe("'");
    expect(editedB.value).toBe('It"\'s & more');
    expect(reparsedAttribute.value.text).toBe(
      text.slice(0, attributeB.valueStart) +
        attributeText +
        text.slice(attributeB.valueEnd)
    );
    expect(reparsedAttribute.value.text).toContain('<!--keep-->');
    expect(reparsedAttribute.value.text).toContain('<![CDATA[X < Y]]>');
    expect(parsed.value.source).toEqual(snapshot);
  });

  test('honours UTF-8 and UTF-16 encodings without changing BOMs or declaration', () => {
    for (const little of [true, false]) {
      const sourceText =
        '<?xml version="1.0" encoding="UTF-16"?><root xmlns="urn:x">你好</root>';
      const bytes = utf16Bom(sourceText, little);
      const parsed = parseXml(bytes);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) {
        continue;
      }
      expect(parsed.value.encoding).toEqual({
        name: little ? 'utf16le' : 'utf16be',
        bomLength: 2,
        hasBom: true,
      });
      const segment = parsed.value.root.textSegments[0]!;
      expect(sourceText.slice(segment.start, segment.end)).toBe('你好');
      const replacement = 'a😀世界';
      const edit = replaceXmlStringRange(
        parsed.value,
        segment.start,
        segment.end,
        replacement
      );
      expect(edit.ok).toBe(true);
      if (!edit.ok) {
        continue;
      }
      expect(edit.value[0]).toBe(little ? 0xff : 0xfe);
      expect(edit.value[1]).toBe(little ? 0xfe : 0xff);
      expect(edit.value.length).toBe(
        bytes.length + (replacement.length - (segment.end - segment.start)) * 2
      );
      const reparsed = parseXml(edit.value);
      expect(reparsed.ok).toBe(true);
      if (!reparsed.ok) {
        continue;
      }
      expect(reparsed.value.encoding).toEqual(parsed.value.encoding);
      expect(reparsed.value.text).toBe(
        sourceText.slice(0, segment.start) +
          replacement +
          sourceText.slice(segment.end)
      );
      expect(xmlTextContent(reparsed.value.root, reparsed.value)).toEqual({
        ok: true,
        value: replacement,
      });
    }

    for (const little of [true, false]) {
      const declaration = little ? 'UTF-16LE' : 'UTF-16BE';
      const sourceText = `<?xml version="1.0" encoding="${declaration}"?><root>😀</root>`;
      const bytes = encodeUtf16(sourceText, little);
      const parsed = parseXml(bytes);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) {
        continue;
      }
      expect(parsed.value.encoding).toEqual({
        name: little ? 'utf16le' : 'utf16be',
        bomLength: 0,
        hasBom: false,
      });
      const segment = parsed.value.root.textSegments[0]!;
      expect(sourceText.slice(segment.start, segment.end)).toBe('😀');
      const edit = replaceXmlStringRange(
        parsed.value,
        segment.start,
        segment.end,
        'q'
      );
      expect(edit.ok).toBe(true);
      if (!edit.ok) {
        continue;
      }
      expect(edit.value.subarray(0, 2)).toEqual(
        little ? Uint8Array.from([0x3c, 0x00]) : Uint8Array.from([0x00, 0x3c])
      );
      const reparsed = parseXml(edit.value);
      expect(reparsed.ok).toBe(true);
      if (!reparsed.ok) {
        continue;
      }
      expect(reparsed.value.encoding).toEqual(parsed.value.encoding);
      expect(reparsed.value.text).toBe(
        sourceText.slice(0, segment.start) + 'q' + sourceText.slice(segment.end)
      );
      expect(xmlTextContent(reparsed.value.root, reparsed.value)).toEqual({
        ok: true,
        value: 'q',
      });
    }

    for (const hasBom of [true, false]) {
      const sourceText =
        '<?xml version="1.0" encoding="UTF-8"?><root>café</root>';
      const bytes = hasBom
        ? utf8WithBom(sourceText)
        : encoder.encode(sourceText);
      const parsed = parseXml(bytes);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) {
        continue;
      }
      expect(parsed.value.encoding).toEqual({
        name: 'utf8',
        bomLength: hasBom ? 3 : 0,
        hasBom,
      });
      const segment = parsed.value.root.textSegments[0]!;
      expect(sourceText.slice(segment.start, segment.end)).toBe('café');
      const replacement = 'x😀y';
      const edit = replaceXmlStringRange(
        parsed.value,
        segment.start,
        segment.end,
        replacement
      );
      expect(edit.ok).toBe(true);
      if (!edit.ok) {
        continue;
      }
      expect(edit.value.subarray(0, 3)).toEqual(
        hasBom
          ? Uint8Array.from([0xef, 0xbb, 0xbf])
          : Uint8Array.from([0x3c, 0x3f, 0x78])
      );
      const reparsed = parseXml(edit.value);
      expect(reparsed.ok).toBe(true);
      if (!reparsed.ok) {
        continue;
      }
      expect(reparsed.value.text).toBe(
        sourceText.slice(0, segment.start) +
          replacement +
          sourceText.slice(segment.end)
      );
      expect(xmlTextContent(reparsed.value.root, reparsed.value)).toEqual({
        ok: true,
        value: replacement,
      });
    }
  });

  test('rejects DTDs, undeclared prefixes, malformed names, XInclude, invalid bytes and limits', () => {
    const dtd = encoder.encode(
      '<!DOCTYPE root [<!ENTITY x "x">]><root>&x;</root>'
    );
    expect(parseXml(dtd)).toMatchObject({
      ok: false,
      error: {code: 'XML_DTD_FORBIDDEN'},
    });
    for (const malformed of ['<×/>', '<\u037e/>', '<a×b/>', '<1root/>']) {
      expect(parseXml(encoder.encode(malformed))).toMatchObject({
        ok: false,
        error: {code: 'XML_INVALID'},
      });
    }
    expect(parseXml(encoder.encode('<é/>')).ok).toBe(true);
    const xinclude = [
      '<root xmlns:xi="http://www.w3.org/2001/XInclude"><xi:include href="file:///etc/passwd" parse="text"/></root>',
      '<root xmlns:xi="http://www.w3.org/2001/XInclude"><xi:include href="https://example.invalid/x"/></root>',
    ];
    for (const document of xinclude) {
      expect(parseXml(encoder.encode(document))).toMatchObject({
        ok: false,
        error: {code: 'XML_XINCLUDE_FORBIDDEN'},
      });
    }
    expect(parseXml(encoder.encode('<root>\u0000</root>'))).toMatchObject({
      ok: false,
      error: {code: 'XML_INVALID'},
    });
    expect(parseXml(encoder.encode('<root>&#X40;</root>'))).toMatchObject({
      ok: false,
      error: {code: 'XML_INVALID'},
    });
    expect(parseXml(encoder.encode('<root>&#x41;</root>'))).toMatchObject({
      ok: true,
    });
    expect(parseXml(Uint8Array.from([0x3c, 0x72, 0xff, 0x3e]))).toMatchObject({
      ok: false,
      error: {code: 'TEXT_ENCODING_INVALID'},
    });
    const validUtf16 = utf16Bom('<root/>', true);
    expect(
      parseXml(validUtf16.subarray(0, validUtf16.length - 1))
    ).toMatchObject({
      ok: false,
      error: {code: 'TEXT_ENCODING_INVALID'},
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
    const small = encoder.encode('<root>abc</root>');
    expect(
      parseXml(small, {...DEFAULT_LIMITS, maxInputBytes: small.length - 1})
    ).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    expect(
      parseXml(small, {...DEFAULT_LIMITS, maxStringCodeUnits: 5})
    ).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    expect(
      parseXml(encoder.encode('<a><b/></a>'), {
        ...DEFAULT_LIMITS,
        maxCollectionItems: 1,
      })
    ).toMatchObject({
      ok: false,
      error: {code: 'LIMIT_EXCEEDED'},
    });
    expect(escapeXmlAttribute('a"b&c') === 'a&quot;b&amp;c').toBe(true);
  });

  test('rejects qualified names whose local part starts with a non-NameStartChar', () => {
    for (const malformed of [
      '<a:r xmlns:a="urn:a"><a:1/></a:r>',
      '<a:r xmlns:a="urn:a"><a:-x/></a:r>',
      '<a:r xmlns:a="urn:a"><a:.x/></a:r>',
      '<r xmlns:a="urn:a" a:1="x"/>',
      '<r xmlns:a="urn:a" a:-x="x"/>',
      '<r xmlns:a="urn:a" a:.x="x"/>',
    ]) {
      expect(parseXml(encoder.encode(malformed))).toMatchObject({
        ok: false,
        error: {code: 'XML_INVALID'},
      });
    }
  });

  test('rejects named entities inherited from the object prototype', () => {
    for (const entity of [
      'toString',
      'constructor',
      '__proto__',
      'hasOwnProperty',
      'valueOf',
    ]) {
      expect(
        parseXml(encoder.encode(`<root>&${entity};</root>`))
      ).toMatchObject({
        ok: false,
        error: {code: 'XML_ENTITY_UNKNOWN'},
      });
    }
  });

  test('rejects an edit that does not parse or changes content outside the replaced range', () => {
    const source = encoder.encode('<root a="one"><child>text</child></root>');
    const snapshot = source.slice();
    const parsed = parseXml(source);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const segment = parsed.value.root.children[0]!.textSegments[0]!;
    expect(
      replaceXmlStringRange(parsed.value, segment.start, segment.end, 'a & b')
    ).toMatchObject({ok: false, error: {code: 'XML_EDIT_VERIFY_FAILED'}});
    expect(
      replaceXmlStringRange(
        parsed.value,
        segment.start,
        segment.end,
        '<other/>'
      )
    ).toMatchObject({ok: false, error: {code: 'XML_EDIT_VERIFY_FAILED'}});
    const attribute = parsed.value.root.attributes[0]!;
    expect(
      replaceXmlStringRange(
        parsed.value,
        attribute.valueStart,
        attribute.valueEnd,
        'a"b'
      )
    ).toMatchObject({ok: false, error: {code: 'XML_EDIT_VERIFY_FAILED'}});
    expect(parsed.value.source).toEqual(snapshot);
  });

  test('accepts an equivalent value edit and rejects one that splits an entity', () => {
    const parsed = parseXml(encoder.encode('<root>A&amp;B</root>'));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const segment = parsed.value.root.textSegments[0]!;
    expect(parsed.value.text.slice(segment.start, segment.end)).toBe('A&amp;B');
    const entityStart = segment.start + 1;
    const edited = replaceXmlStringRange(
      parsed.value,
      entityStart,
      entityStart + '&amp;'.length,
      '&#38;'
    );
    expect(edited.ok).toBe(true);
    if (!edited.ok) {
      return;
    }
    const reparsed = parseXml(edited.value);
    expect(reparsed.ok).toBe(true);
    if (!reparsed.ok) {
      return;
    }
    expect(reparsed.value.text).toBe('<root>A&#38;B</root>');
    expect(xmlTextContent(reparsed.value.root, reparsed.value)).toEqual({
      ok: true,
      value: 'A&B',
    });
    expect(
      replaceXmlStringRange(parsed.value, entityStart + 1, entityStart + 4, 'x')
    ).toMatchObject({ok: false, error: {code: 'XML_EDIT_VERIFY_FAILED'}});
  });

  test('concatenates text, CDATA and child content in document order', () => {
    const parsed = parseXml(
      encoder.encode(
        '<root>a<one>b</one>c<![CDATA[d]]>e<two>f<![CDATA[g]]></two>h</root>'
      )
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(xmlTextContent(parsed.value.root, parsed.value)).toEqual({
      ok: true,
      value: 'abcdefgh',
    });
  });

  test('reads many CDATA segments without losing content', () => {
    const count = 4000;
    const parsed = parseXml(
      encoder.encode(`<root>${'<![CDATA[x]]>'.repeat(count)}</root>`)
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value.root.textSegments.length).toBe(count);
    expect(xmlTextContent(parsed.value.root, parsed.value)).toEqual({
      ok: true,
      value: 'x'.repeat(count),
    });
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
    const keywords = getXmpProperty(
      parsed.value,
      'http://ns.adobe.com/pdf/1.3/',
      'Keywords'
    );
    expect(keywords?.value.kind).toBe('bag');
    expect(keywords?.value.children?.map((item) => item.text)).toEqual([
      'one',
      'two',
    ]);
    expect(xmpValueLeaves(title!.value)).toHaveLength(2);
  });

  test('parses qualifiers and retains unknown property raw values', () => {
    const source = encoder.encode(
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:acme="urn:acme:unknown"><rdf:Description rdf:about=""><exif:Flash rdf:parseType="Resource"><rdf:value>1</rdf:value><exif:Fired>True</exif:Fired></exif:Flash><acme:Mystery>raw &amp; value</acme:Mystery></rdf:Description></rdf:RDF>`
    );
    const parsed = parseXmp(source);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const flash = getXmpProperty(
      parsed.value,
      'http://ns.adobe.com/exif/1.0/',
      'Flash'
    );
    expect(flash?.value.kind).toBe('struct');
    expect(flash?.value.raw.type).toBe('xmp.struct');
    expect(JSON.stringify(flash?.value.raw.data)).toContain(
      '"localName":"Fired"'
    );
    expect(
      flash?.value.children?.map((child) => [
        child.name.namespaceUri,
        child.name.localName,
        child.text,
      ])
    ).toEqual([
      [RDF_NAMESPACE, 'value', '1'],
      ['http://ns.adobe.com/exif/1.0/', 'Fired', 'True'],
    ]);
    const mystery = getXmpProperty(parsed.value, 'urn:acme:unknown', 'Mystery');
    expect(mystery?.value.kind).toBe('simple');
    expect(mystery?.value.name.qname).toBe('acme:Mystery');
    expect(mystery?.value.raw).toEqual({
      type: 'xmp.simple',
      data: 'raw & value',
      text: 'raw & value',
    });
  });

  test('rejects builder input that is malformed or cannot round-trip', () => {
    const base = {
      prefix: 'tiff',
      namespaceUri: 'http://ns.adobe.com/tiff/1.0/',
      localName: 'Make',
      kind: 'simple' as const,
      text: 'Camera',
    };
    const invalidProperties = [
      {...base, prefix: 'bad prefix'},
      {...base, prefix: '1bad'},
      {...base, localName: 'bad name'},
      {...base, localName: '1Make'},
      {...base, prefix: 'xml', namespaceUri: 'urn:not-xml'},
      {...base, prefix: 'XML'},
      {...base, prefix: 'xmlns', namespaceUri: 'urn:not-xmlns'},
      {...base, prefix: 'rdf', namespaceUri: RDF_NAMESPACE, localName: 'Thing'},
      {...base, prefix: 'alias', namespaceUri: RDF_NAMESPACE},
      {...base, namespaceUri: ''},
      {...base, namespaceUri: 'http://www.w3.org/XML/1998/namespace'},
      {...base, namespaceUri: 'http://www.w3.org/2000/xmlns/'},
      {...base, namespaceUri: 'urn:bad\u0000uri'},
      {
        ...base,
        prefix: 'xi',
        namespaceUri: 'http://www.w3.org/2001/XInclude',
        localName: 'Thing',
      },
      {...base, text: 'a\u0000b'},
      {...base, kind: 'alt' as const, items: [{text: 'a\u0000b'}]},
      {
        ...base,
        kind: 'alt' as const,
        items: [{text: 'x', lang: 'e\u0000n'}],
      },
    ];
    for (const property of invalidProperties) {
      const builtProperty = buildXmpPacket([property]);
      expect(builtProperty.ok).toBe(false);
      if (!builtProperty.ok) {
        expect(builtProperty.error.code).toBe('XMP_BUILD_INVALID');
      }
    }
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

  test('blocks markup-only leaf edits and preserves self-closing spacing', () => {
    const source = encoder.encode(
      `<rdf:RDF xmlns:rdf="${RDF_NAMESPACE}" xmlns:tiff="http://ns.adobe.com/tiff/1.0/"><rdf:Description rdf:about=""><tiff:Software><!--keep this comment--></tiff:Software><tiff:Model><?keep processing?></tiff:Model><tiff:Artist>Old<!--keep--></tiff:Artist><tiff:ImageDescription  /></rdf:Description></rdf:RDF>`
    );
    const parsed = parseXmp(source);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    const tiffNamespace = 'http://ns.adobe.com/tiff/1.0/';
    const commentLeaf = getXmpProperty(
      parsed.value,
      tiffNamespace,
      'Software'
    )!;
    expect(commentLeaf.value.text).toBe('');
    const commentEdit = replaceXmpLeafText(
      parsed.value,
      commentLeaf.value,
      'New'
    );
    expect(commentEdit.ok).toBe(false);
    if (!commentEdit.ok) {
      expect(commentEdit.error.code).toBe('XMP_EDIT_BLOCKED');
    }
    const instructionLeaf = getXmpProperty(
      parsed.value,
      tiffNamespace,
      'Model'
    )!;
    const instructionEdit = replaceXmpLeafText(
      parsed.value,
      instructionLeaf.value,
      'New'
    );
    expect(instructionEdit.ok).toBe(false);
    if (!instructionEdit.ok) {
      expect(instructionEdit.error.code).toBe('XMP_EDIT_BLOCKED');
    }
    const artistLeaf = getXmpProperty(parsed.value, tiffNamespace, 'Artist')!;
    const artistEdit = replaceXmpLeafText(
      parsed.value,
      artistLeaf.value,
      'New'
    );
    expect(artistEdit.ok).toBe(true);
    if (artistEdit.ok) {
      const editedText = decodeUtf8(artistEdit.value);
      expect(
        editedText.ok &&
          editedText.value.includes('<tiff:Artist>New<!--keep--></tiff:Artist>')
      ).toBe(true);
    }
    const spacedLeaf = getXmpProperty(
      parsed.value,
      tiffNamespace,
      'ImageDescription'
    )!;
    const spacedEdit = replaceXmpLeafText(
      parsed.value,
      spacedLeaf.value,
      'New <text>'
    );
    expect(spacedEdit.ok).toBe(true);
    if (spacedEdit.ok) {
      const before = decodeUtf8(source);
      const after = decodeUtf8(spacedEdit.value);
      expect(before.ok && after.ok).toBe(true);
      if (before.ok && after.ok) {
        expect(after.value).toBe(
          before.value.replace(
            '<tiff:ImageDescription  />',
            '<tiff:ImageDescription  >New &lt;text&gt;</tiff:ImageDescription>'
          )
        );
      }
      const reparsed = parseXmp(spacedEdit.value);
      expect(reparsed.ok).toBe(true);
      if (reparsed.ok) {
        expect(
          getXmpProperty(reparsed.value, tiffNamespace, 'ImageDescription')
            ?.value.text
        ).toBe('New <text>');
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
    const emptySplit = splitExtendedXmp(
      '0123456789abcdef0123456789abcdef',
      new Uint8Array(0)
    );
    expect(emptySplit.ok).toBe(false);
    if (!emptySplit.ok) {
      expect(emptySplit.error.code).toBe('XMP_EXTENDED_INVALID');
    }
    expect(reassembleExtendedXmp([]).ok).toBe(false);
    const firstChunk = split.value[0]!;
    const tampered = split.value.map((chunk, index) =>
      index === 0 ? {...chunk, offset: 1} : chunk
    );
    expect(reassembleExtendedXmp(tampered).ok).toBe(false);
    expect(reassembleExtendedXmp(split.value.slice(0, 1)).ok).toBe(false);
    const wrongGuid = split.value.map((chunk, index) =>
      index === 0 ? {...chunk, guid: 'fedcba9876543210fedcba9876543210'} : chunk
    );
    expect(reassembleExtendedXmp(wrongGuid).ok).toBe(false);
    const wrongLength = split.value.map((chunk, index) =>
      index === 0 ? {...chunk, totalLength: chunk.totalLength + 1} : chunk
    );
    expect(reassembleExtendedXmp(wrongLength).ok).toBe(false);
    const wrongLaterLength = split.value.map((chunk, index) =>
      index === 1 ? {...chunk, totalLength: chunk.totalLength + 1} : chunk
    );
    expect(reassembleExtendedXmp(wrongLaterLength).ok).toBe(false);
    expect(reassembleExtendedXmp([...split.value, firstChunk]).ok).toBe(false);
    expect(
      reassembleExtendedXmp([
        {
          guid: firstChunk.guid,
          totalLength: 3,
          offset: 0,
          data: new Uint8Array(0),
        },
        {
          guid: firstChunk.guid,
          totalLength: 3,
          offset: 0,
          data: new Uint8Array(0),
        },
        {
          guid: firstChunk.guid,
          totalLength: 3,
          offset: 0,
          data: encoder.encode('abc'),
        },
      ]).ok
    ).toBe(false);
    expect(
      reassembleExtendedXmp([
        {
          guid: firstChunk.guid,
          totalLength: 3,
          offset: 0,
          data: encoder.encode('abcd'),
        },
      ]).ok
    ).toBe(false);
  });
});
