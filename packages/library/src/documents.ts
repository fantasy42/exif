import {bindFormatApi} from './core/planning/api.ts';
import {DOCUMENT_ADAPTERS} from './formats/document-adapters.ts';
import {IMAGE_ADAPTERS} from './formats/image-adapters.ts';

const api = bindFormatApi([...IMAGE_ADAPTERS, ...DOCUMENT_ADAPTERS]);

export const {inspect, planEdit, planClean, applyPlan} = api;

export type * from './core/contracts/model.ts';
export type {FieldId} from './core/fields/registry.ts';
