import type {Limits} from '../../../core/contracts/model.ts';
import type {ImageInspectionDraft} from '../../../image/inspection/index.ts';

export interface JpegPreviewResource {
  id: string;
  label: string;
  mediaType?: string;
  bytes: Uint8Array;
}

export interface JpegCarrierContext {
  draft: ImageInspectionDraft;
  limits: Limits;
  subject: string;
  scopePrefix: string;
  fileBytes: Uint8Array;
  referencedRanges: Array<{start: number; end: number}>;
  inspectPreviewJpeg(resource: JpegPreviewResource): void;
  inspectEmbeddedJpeg(resource: JpegPreviewResource): void;
}
