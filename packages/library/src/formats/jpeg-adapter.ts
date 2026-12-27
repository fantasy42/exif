import type {FormatAdapter} from '../core/adapter.ts';

import {inspectJpeg} from './jpeg-inspect.ts';
import {applyJpegEdit, verifyJpegEdit} from './jpeg-edit-apply.ts';
import {planJpegEdit} from './jpeg-edit-plan.ts';

export const JPEG_ADAPTER: FormatAdapter = {
  id: 'jpeg',
  mimeType: 'image/jpeg',
  detect(input) {
    return input.byteLength >= 2 && input[0] === 0xff && input[1] === 0xd8
      ? {variant: 'jpeg'}
      : null;
  },
  inspect(input, context) {
    return inspectJpeg(input, {
      limits: context.limits,
      diagnosticsLevel: context.diagnosticsLevel,
    });
  },
  planEdit(input, request, options, context) {
    return planJpegEdit(input, request, options, context);
  },
  apply(input, plan, context) {
    return applyJpegEdit(input, plan, context);
  },
  verifyWrite(input, output, plan, context) {
    return verifyJpegEdit(input, output, plan, context);
  },
};
