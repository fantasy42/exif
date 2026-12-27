const marker = process.argv[2];
if (marker === undefined || marker.length === 0) {
  throw new Error('The environment probe requires a marker argument.');
}
if (process.env.OPENSSL_PATH !== marker) {
  throw new Error('OPENSSL_PATH did not reach the verification script.');
}
process.stdout.write(`environment probe passed: ${marker}\n`);
