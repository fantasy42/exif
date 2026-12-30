import type {JpegCarrierContext} from '../carriers/context.ts';

import {parseIccProfile} from '../../../codecs/icc/index.ts';
import {parseJpegIccChunk, reassembleJpegIccChunks} from '../carriers/icc.ts';
import {InspectionLimitSignal} from '../../../image/inspection/index.ts';
import {concatBytes} from '../../../core/primitives/bytes.ts';
import {entryWarning} from '../../../image/inspection/index.ts';

export function processIcc(
  context: JpegCarrierContext,
  payloads: ReadonlyArray<Uint8Array>,
  scope: string
): void {
  const {draft, subject, limits} = context;
  if (payloads.length === 0) {
    return;
  }
  const parsedChunks: Array<{
    sequence: number;
    total: number;
    data: Uint8Array;
  }> = [];
  let allChunksValid = true;
  payloads.forEach((payload, index) => {
    const parsed = parseJpegIccChunk(payload);
    if (!parsed.ok) {
      allChunksValid = false;
      draft.addEntry({
        subject,
        scope,
        family: 'icc',
        key: 'icc:chunk',
        part: `chunk:${index}`,
        raw: {
          type: 'icc.chunk',
          data: null,
          bytes: payload.slice(),
        },
        role: 'interpretation',
        editable: false,
        deletable: false,
        value: null,
        valueState: 'invalid',
        diagnostics: [entryWarning(parsed.error, subject, scope)],
      });
      return;
    }
    parsedChunks.push(parsed.value);
  });
  if (!allChunksValid) {
    return;
  }
  const reassembled = reassembleJpegIccChunks(payloads, limits);
  if (!reassembled.ok) {
    if (reassembled.error.code === 'LIMIT_EXCEEDED') {
      throw new InspectionLimitSignal(reassembled.error);
    }
    draft.addEntry({
      subject,
      scope,
      family: 'icc',
      key: 'icc:chunks',
      raw: {
        type: 'icc.chunks',
        data: parsedChunks.map((chunk) => ({
          sequence: chunk.sequence,
          total: chunk.total,
          length: chunk.data.byteLength,
        })),
        bytes: concatBytes(parsedChunks.map((chunk) => chunk.data)),
      },
      role: 'interpretation',
      editable: false,
      deletable: false,
      value: null,
      valueState: 'invalid',
      diagnostics: [entryWarning(reassembled.error, subject, scope)],
    });
    return;
  }
  const profile = parseIccProfile(reassembled.value, limits);
  if (!profile.ok) {
    if (profile.error.code === 'LIMIT_EXCEEDED') {
      throw new InspectionLimitSignal(profile.error);
    }
    draft.addEntry({
      subject,
      scope,
      family: 'icc',
      key: 'icc:profile',
      raw: {
        type: 'icc.profile',
        data: null,
        bytes: reassembled.value.slice(),
      },
      role: 'interpretation',
      editable: false,
      deletable: false,
      value: null,
      valueState: 'invalid',
      diagnostics: [entryWarning(profile.error, subject, scope)],
    });
    return;
  }
  const value = profile.value;
  draft.addEntry({
    subject,
    scope,
    family: 'icc',
    key: 'icc:profile',
    raw: {
      type: 'icc.profile',
      data: {
        header: value.header,
        tags: value.tags.map((tag) => ({
          signature: tag.signature,
          offset: tag.offset,
          size: tag.size,
        })),
        ...(value.description === undefined
          ? null
          : {description: value.description}),
        ...(value.descriptionLanguage === undefined
          ? null
          : {descriptionLanguage: value.descriptionLanguage}),
      },
      bytes: reassembled.value.slice(),
    },
    role: 'interpretation',
    editable: false,
    deletable: false,
    diagnostics: value.diagnostics.map((diagnostic) =>
      entryWarning(diagnostic, subject, scope)
    ),
  });
}
