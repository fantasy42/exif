import type {JpegCarrierContext} from './context.ts';

import {warning} from '../../../core/contracts/diagnostics.ts';
import {decodeComText} from '../../../image/values/index.ts';

export function processCom(
  context: JpegCarrierContext,
  payload: Uint8Array,
  scope: string
): void {
  const {draft, subject} = context;
  const decoded = decodeComText(payload);
  const entry = draft.addEntry({
    subject,
    scope,
    family: 'container',
    key: 'container:COM',
    raw: {
      type: 'jpeg.comment',
      ...(decoded.ok
        ? {data: decoded.value, text: decoded.value}
        : {data: null}),
      bytes: payload.slice(),
    },
    role: 'metadata',
    editable: true,
    deletable: true,
    value: decoded.ok ? {kind: 'text', text: decoded.value} : null,
    valueState: decoded.ok ? 'known' : 'invalid',
    diagnostics: decoded.ok
      ? []
      : [
          warning(decoded.error.code, decoded.error.message, {
            subject,
            scope,
          }),
        ],
  });
  draft.addOccurrence({
    subject,
    field: 'comment',
    valueKind: 'text',
    location: `${scope}/com`,
    scope,
    entries: [entry.id],
    value: decoded.ok ? {kind: 'text', text: decoded.value} : null,
    state: decoded.ok ? 'known' : 'invalid',
    editable: true,
    deletable: true,
  });
}
