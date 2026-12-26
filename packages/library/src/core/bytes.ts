// The built-in tag getter reads the typed-array slot; a Symbol.toStringTag
// property can be spoofed, and instanceof fails across realms.
export function isUint8Array(value: unknown): value is Uint8Array {
  if (!ArrayBuffer.isView(value)) {
    return false;
  }
  const typedArrayName: unknown = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(Uint8Array.prototype),
    Symbol.toStringTag
  )?.get?.call(value);
  return typedArrayName === 'Uint8Array';
}
