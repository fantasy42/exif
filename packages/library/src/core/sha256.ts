const ROUND_CONSTANTS = new Uint32Array([
  0x42_8a_2f_98, 0x71_37_44_91, 0xb5_c0_fb_cf, 0xe9_b5_db_a5, 0x39_56_c2_5b,
  0x59_f1_11_f1, 0x92_3f_82_a4, 0xab_1c_5e_d5, 0xd8_07_aa_98, 0x12_83_5b_01,
  0x24_31_85_be, 0x55_0c_7d_c3, 0x72_be_5d_74, 0x80_de_b1_fe, 0x9b_dc_06_a7,
  0xc1_9b_f1_74, 0xe4_9b_69_c1, 0xef_be_47_86, 0x0f_c1_9d_c6, 0x24_0c_a1_cc,
  0x2d_e9_2c_6f, 0x4a_74_84_aa, 0x5c_b0_a9_dc, 0x76_f9_88_da, 0x98_3e_51_52,
  0xa8_31_c6_6d, 0xb0_03_27_c8, 0xbf_59_7f_c7, 0xc6_e0_0b_f3, 0xd5_a7_91_47,
  0x06_ca_63_51, 0x14_29_29_67, 0x27_b7_0a_85, 0x2e_1b_21_38, 0x4d_2c_6d_fc,
  0x53_38_0d_13, 0x65_0a_73_54, 0x76_6a_0a_bb, 0x81_c2_c9_2e, 0x92_72_2c_85,
  0xa2_bf_e8_a1, 0xa8_1a_66_4b, 0xc2_4b_8b_70, 0xc7_6c_51_a3, 0xd1_92_e8_19,
  0xd6_99_06_24, 0xf4_0e_35_85, 0x10_6a_a0_70, 0x19_a4_c1_16, 0x1e_37_6c_08,
  0x27_48_77_4c, 0x34_b0_bc_b5, 0x39_1c_0c_b3, 0x4e_d8_aa_4a, 0x5b_9c_ca_4f,
  0x68_2e_6f_f3, 0x74_8f_82_ee, 0x78_a5_63_6f, 0x84_c8_78_14, 0x8c_c7_02_08,
  0x90_be_ff_fa, 0xa4_50_6c_eb, 0xbe_f9_a3_f7, 0xc6_71_78_f2,
]);

const INITIAL_HASH = new Uint32Array([
  0x6a_09_e6_67, 0xbb_67_ae_85, 0x3c_6e_f3_72, 0xa5_4f_f5_3a, 0x51_0e_52_7f,
  0x9b_05_68_8c, 0x1f_83_d9_ab, 0x5b_e0_cd_19,
]);

function rotateRight(value: number, shift: number): number {
  return (value >>> shift) | (value << (32 - shift));
}

function compress(state: Uint32Array, block: Uint8Array, offset: number): void {
  const schedule = new Uint32Array(64);
  const view = new DataView(block.buffer, block.byteOffset + offset, 64);
  for (let index = 0; index < 16; index += 1) {
    schedule[index] = view.getUint32(index * 4, false);
  }
  for (let index = 16; index < 64; index += 1) {
    const scheduleWordMinus15 = schedule[index - 15]!;
    const scheduleWordMinus2 = schedule[index - 2]!;
    const smallSigma0 =
      rotateRight(scheduleWordMinus15, 7) ^
      rotateRight(scheduleWordMinus15, 18) ^
      (scheduleWordMinus15 >>> 3);
    const smallSigma1 =
      rotateRight(scheduleWordMinus2, 17) ^
      rotateRight(scheduleWordMinus2, 19) ^
      (scheduleWordMinus2 >>> 10);
    schedule[index] =
      (schedule[index - 16]! +
        smallSigma0 +
        schedule[index - 7]! +
        smallSigma1) >>>
      0;
  }
  let workingA = state[0]!;
  let workingB = state[1]!;
  let workingC = state[2]!;
  let workingD = state[3]!;
  let workingE = state[4]!;
  let workingF = state[5]!;
  let workingG = state[6]!;
  let workingH = state[7]!;
  for (let index = 0; index < 64; index += 1) {
    const largeSigma1 =
      rotateRight(workingE, 6) ^
      rotateRight(workingE, 11) ^
      rotateRight(workingE, 25);
    const choose = (workingE & workingF) ^ (~workingE & workingG);
    const roundTerm1 =
      (workingH +
        largeSigma1 +
        choose +
        ROUND_CONSTANTS[index]! +
        schedule[index]!) >>>
      0;
    const largeSigma0 =
      rotateRight(workingA, 2) ^
      rotateRight(workingA, 13) ^
      rotateRight(workingA, 22);
    const majority =
      (workingA & workingB) ^ (workingA & workingC) ^ (workingB & workingC);
    const roundTerm2 = (largeSigma0 + majority) >>> 0;
    workingH = workingG;
    workingG = workingF;
    workingF = workingE;
    workingE = (workingD + roundTerm1) >>> 0;
    workingD = workingC;
    workingC = workingB;
    workingB = workingA;
    workingA = (roundTerm1 + roundTerm2) >>> 0;
  }
  state[0] = (state[0]! + workingA) >>> 0;
  state[1] = (state[1]! + workingB) >>> 0;
  state[2] = (state[2]! + workingC) >>> 0;
  state[3] = (state[3]! + workingD) >>> 0;
  state[4] = (state[4]! + workingE) >>> 0;
  state[5] = (state[5]! + workingF) >>> 0;
  state[6] = (state[6]! + workingG) >>> 0;
  state[7] = (state[7]! + workingH) >>> 0;
}

export function sha256(data: Uint8Array): Uint8Array {
  const bitLength = data.byteLength * 8;
  const paddedLength = Math.ceil((data.byteLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.byteLength] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(
    paddedLength - 8,
    Math.floor(bitLength / 0x1_00_00_00_00),
    false
  );
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
  const state = new Uint32Array(INITIAL_HASH);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    compress(state, padded, offset);
  }
  const output = new Uint8Array(32);
  const outputView = new DataView(output.buffer);
  for (let index = 0; index < 8; index += 1) {
    outputView.setUint32(index * 4, state[index]!, false);
  }
  return output;
}

const HEX_DIGITS = '0123456789abcdef';

export function toHex(bytes: Uint8Array): string {
  let result = '';
  for (const byte of bytes) {
    result += HEX_DIGITS[byte >>> 4]! + HEX_DIGITS[byte & 0x0f]!;
  }
  return result;
}

export function sha256Hex(data: Uint8Array): string {
  return toHex(sha256(data));
}
