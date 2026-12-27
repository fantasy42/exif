import type {FormatAdapter} from '../core/adapter.ts';

import {applyJpegClean, planJpegClean} from './jpeg-clean.ts';
import {applyJpegEdit, verifyJpegEdit} from './jpeg-edit-apply.ts';
import {planJpegEdit} from './jpeg-edit-plan.ts';
import {inspectJpeg} from './jpeg-inspect.ts';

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
  planClean(input, options, context) {
    return planJpegClean(input, options, context);
  },
  apply(input, plan, context) {
    return plan.kind === 'clean'
      ? applyJpegClean(input, plan, context)
      : applyJpegEdit(input, plan, context);
  },
  verifyWrite(input, output, plan, context) {
    return verifyJpegEdit(input, output, plan, context);
  },
};
