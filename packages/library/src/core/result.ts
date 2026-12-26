import type {Diagnostic, Result} from './model.ts';

import {error as buildErrorDiagnostic} from './diagnostics.ts';

export function ok<T>(value: T): {ok: true; value: T} {
  return {ok: true, value};
}

export function errorResult<T = never>(
  code: string,
  message: string,
  details?: Parameters<typeof buildErrorDiagnostic>[2]
): Result<T> {
  return {ok: false, error: buildErrorDiagnostic(code, message, details)};
}

export function diagnosticError<T = never>(diagnostic: Diagnostic): Result<T> {
  return {ok: false, error: diagnostic};
}

export function isOk<T>(result: Result<T>): result is {ok: true; value: T} {
  return result.ok;
}
