// oxlint-disable-next-line quality/no-unsafe-dictionary-type
export type UnknownRecord = {[key: string]: unknown};

export function isUnknownRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
