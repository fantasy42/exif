export function isUint8Array(value: unknown): value is Uint8Array {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.toString.call(value) === '[object Uint8Array]'
  );
}
