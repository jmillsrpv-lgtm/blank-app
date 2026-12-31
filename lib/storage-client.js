// Lazy-loads @vercel/blob so test suites can inject private storage doubles without requiring installed network packages.
let sdk;
class FallbackBlobPreconditionFailedError extends Error {}
function load() {
  if (!sdk) sdk = require('@vercel/blob');
  return sdk;
}
const client = {
  get: (...args) => load().get(...args),
  put: (...args) => load().put(...args),
  list: (...args) => load().list(...args),
  del: (...args) => load().del(...args),
  BlobPreconditionFailedError: FallbackBlobPreconditionFailedError,
};
try {
  sdk = require('@vercel/blob');
  if (sdk && sdk.BlobPreconditionFailedError) {
    client.BlobPreconditionFailedError = sdk.BlobPreconditionFailedError;
  }
} catch {}
module.exports = client;
