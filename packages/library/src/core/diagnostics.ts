import type {Diagnostic} from './model.ts';

type DiagnosticDetails = Pick<Diagnostic, 'path' | 'subject' | 'scope'>;

export function info(
  code: string,
  message: string,
  details?: DiagnosticDetails
): Diagnostic {
  return {code, severity: 'info', message, ...details};
}

export function warning(
  code: string,
  message: string,
  details?: DiagnosticDetails
): Diagnostic {
  return {code, severity: 'warning', message, ...details};
}

export function error(
  code: string,
  message: string,
  details?: DiagnosticDetails
): Diagnostic {
  return {code, severity: 'error', message, ...details};
}
