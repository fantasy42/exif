const SHIFT_AMOUNTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5,
  9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11,
  16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15,
  21,
];

const TABLE = Array.from(
  {length: 64},
  (_, index) =>
    Math.floor(Math.abs(Math.sin(index + 1)) * 0x1_00_00_00_00) >>> 0
);

function rotateLeft(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}

export function md5(bytes: Uint8Array): Uint8Array {
  const bitLength = BigInt(bytes.byteLength) * 8n;
  const paddedLength = Math.ceil((bytes.byteLength + 8) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.byteLength] = 0x80;
  for (let index = 0; index < 8; index += 1) {
    padded[paddedLength - 8 + index] = Number(
      (bitLength >> BigInt(8 * index)) & 0xffn
    );
  }
  let a0 = 0x67_45_23_01;
  let b0 = 0xef_cd_ab_89;
  let c0 = 0x98_ba_dc_fe;
  let d0 = 0x10_32_54_76;
  const view = new DataView(padded.buffer);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    const words = Array.from({length: 16}, (_, index) =>
      view.getUint32(offset + index * 4, true)
    );
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let index = 0; index < 64; index += 1) {
      let f: number;
      let g: number;
      if (index < 16) {
        f = (b & c) | (~b & d);
        g = index;
      } else if (index < 32) {
        f = (d & b) | (~d & c);
        g = (5 * index + 1) % 16;
      } else if (index < 48) {
        f = b ^ c ^ d;
        g = (3 * index + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * index) % 16;
      }
      const sum = (a + f + TABLE[index]! + words[g]!) >>> 0;
      const next = (b + rotateLeft(sum, SHIFT_AMOUNTS[index]!)) >>> 0;
      a = d;
      d = c;
      c = b;
      b = next;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  const output = new Uint8Array(16);
  const outView = new DataView(output.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return output;
}

export function md5HexUpper(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of md5(bytes)) {
    hex += byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return hex;
}
