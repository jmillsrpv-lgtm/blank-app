// Preview and development deployments must never inherit production access.
module.exports = function isolated() {
  return Boolean(process.env.VERCEL || process.env.VERCEL_ENV) &&
    process.env.VERCEL_ENV !== "production";
};
