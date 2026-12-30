export * from './document.ts';
export {
  containsInvalidXmlCharacter,
  decodeXmlAttribute,
  decodeXmlText,
  escapeXmlAttribute,
  escapeXmlText,
} from './text.ts';
export type {
  XmlAttribute,
  XmlDocument,
  XmlElement,
  XmlEncodingInfo,
  XmlTextSegment,
} from './types.ts';
