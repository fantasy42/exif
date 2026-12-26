import {error} from './diagnostics.ts';
import type {Diagnostic, Result} from './model.ts';

export function ok<T>(value: T): {ok: true; value: T} {
  return {ok: true, value};
}

export function err<T = never>(
  code: string,
  message: string,
  details?: Parameters<typeof error>[2]
): Result<T> {
  return {ok: false, error: error(code, message, details)};
}

export function diagnosticError<T = never>(diagnostic: Diagnostic): Result<T> {
  return {ok: false, error: diagnostic};
}

export function isOk<T>(result: Result<T>): result is {ok: true; value: T} {
  return result.ok;
}
