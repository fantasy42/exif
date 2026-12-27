export const JPEG_MARKER_TEM = 0x01;
export const JPEG_MARKER_SOF0 = 0xc0;
export const JPEG_MARKER_SOF2 = 0xc2;
export const JPEG_MARKER_SOI = 0xd8;
export const JPEG_MARKER_EOI = 0xd9;
export const JPEG_MARKER_SOS = 0xda;
export const JPEG_MARKER_DQT = 0xdb;
export const JPEG_MARKER_DHT = 0xc4;
export const JPEG_MARKER_DRI = 0xdd;
export const JPEG_MARKER_APP0 = 0xe0;
export const JPEG_MARKER_APP1 = 0xe1;
export const JPEG_MARKER_APP2 = 0xe2;
export const JPEG_MARKER_APP11 = 0xeb;
export const JPEG_MARKER_APP13 = 0xed;
export const JPEG_MARKER_APP14 = 0xee;
export const JPEG_MARKER_COM = 0xfe;

export const MAX_JPEG_SEGMENT_PAYLOAD = 65_533;

const FRAME_MARKERS: ReadonlySet<number> = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

export function isJpegStandaloneMarker(marker: number): boolean {
  return (
    marker === JPEG_MARKER_TEM || (marker >= 0xd0 && marker <= JPEG_MARKER_EOI)
  );
}

export function isJpegLengthMarker(marker: number): boolean {
  return (
    Number.isInteger(marker) &&
    marker >= 0x02 &&
    marker <= 0xfe &&
    !isJpegStandaloneMarker(marker)
  );
}

export function isJpegFrameMarker(marker: number): boolean {
  return FRAME_MARKERS.has(marker);
}

export interface JpegMarker {
  marker: number;
  start: number;
  fillBytes: number;
  codeOffset: number;
  hasLength: boolean;
  length?: number;
  payloadStart: number;
  payloadEnd: number;
  end: number;
  payload: Uint8Array;
}

export interface JpegScan {
  sosMarkerIndex: number;
  start: number;
  end: number;
  restartMarkerCount: number;
}

export interface JpegFrame {
  sofMarker: typeof JPEG_MARKER_SOF0 | typeof JPEG_MARKER_SOF2;
  variant: 'baseline' | 'progressive';
  precision: 8;
  width: number;
  height: number;
  componentCount: number;
}

export interface JpegFile {
  bytes: Uint8Array;
  markers: ReadonlyArray<JpegMarker>;
  scans: ReadonlyArray<JpegScan>;
  frame: JpegFrame;
  eoiMarkerIndex: number;
  trailingStart: number;
  trailing: Uint8Array;
}
