import type {JpegCarrierContext} from './context.ts';

export function processUnknownApp(
  context: JpegCarrierContext,
  payload: Uint8Array,
  scope: string,
  keySuffix: string
): void {
  context.draft.addEntry({
    subject: context.subject,
    scope,
    family: 'container',
    key: `container:${keySuffix}`,
    raw: {
      type: 'jpeg.appn',
      data: null,
      bytes: payload.slice(),
    },
    role: 'metadata',
    editable: false,
    deletable: true,
  });
}
