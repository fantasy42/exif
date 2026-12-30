import type {Diagnostic, Limits} from '../../core/contracts/model.ts';

export interface XmlEncodingInfo {
  name: 'utf8' | 'utf16le' | 'utf16be';
  bomLength: number;
  hasBom: boolean;
}

export interface XmlTextSegment {
  kind: 'text' | 'cdata';
  start: number;
  end: number;
}

export interface XmlAttribute {
  qname: string;
  prefix?: string;
  localName: string;
  namespaceUri: string;
  value: string;
  valueStart: number;
  valueEnd: number;
  quote: '"' | "'";
  start: number;
  end: number;
}

export interface XmlElement {
  qname: string;
  prefix?: string;
  localName: string;
  namespaceUri: string;
  start: number;
  end: number;
  startTagEnd: number;
  endTagStart: number;
  contentStart: number;
  contentEnd: number;
  selfClosing: boolean;
  depth: number;
  attributes: Array<XmlAttribute>;
  children: Array<XmlElement>;
  textSegments: Array<XmlTextSegment>;
}

export interface XmlDocument {
  source: Uint8Array;
  text: string;
  encoding: XmlEncodingInfo;
  /** Byte offset in `source` for each UTF-16 code-unit boundary in `text`. */
  stringToByte: Int32Array;
  root: XmlElement;
  elements: Array<XmlElement>;
  diagnostics: Array<Diagnostic>;
  limits: Limits;
}
