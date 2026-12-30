import type {JpegCarrierContext} from './context.ts';

import {warning} from '../../../core/contracts/diagnostics.ts';
import {startsWithBytes} from '../../../core/primitives/bytes.ts';

export const ADOBE_APP14_HEADER = 'Adobe';

export function processApp14(
  context: JpegCarrierContext,
  payload: Uint8Array,
  scope: string
): void {
  const {draft, subject} = context;
  if (
    payload.byteLength >= 12 &&
    startsWithBytes(payload, ADOBE_APP14_HEADER)
  ) {
    const view = new DataView(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength
    );
    draft.addEntry({
      subject,
      scope,
      family: 'container',
      key: 'container:APP14/transform',
      raw: {
        type: 'jpeg.app14',
        data: {
          version: view.getUint16(5, false),
          flags0: view.getUint16(7, false),
          flags1: view.getUint16(9, false),
          transform: payload[11]!,
        },
        bytes: payload.slice(),
      },
      role: 'structure',
      editable: false,
      deletable: false,
    });
    return;
  }
  draft.addEntry({
    subject,
    scope,
    family: 'container',
    key: 'container:APP14',
    raw: {
      type: 'jpeg.app14',
      data: null,
      bytes: payload.slice(),
    },
    role: 'structure',
    editable: false,
    deletable: false,
    value: null,
    valueState: 'invalid',
    diagnostics: [
      warning(
        'APP14_INVALID',
        'Adobe APP14 payload is truncated or missing its signature.',
        {
          subject,
          scope,
        }
      ),
    ],
  });
}
