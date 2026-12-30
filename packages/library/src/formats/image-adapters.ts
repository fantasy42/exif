import type {FormatAdapter} from '../core/contracts/adapter.ts';

import {JPEG_ADAPTER} from './jpeg/index.ts';

export const IMAGE_ADAPTERS: ReadonlyArray<FormatAdapter> = [JPEG_ADAPTER];
