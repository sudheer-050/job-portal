'use strict';

// HTTP on either public host upgrades to HTTPS on that same host.
// myhai.org/jobs stays on myhai.org; it is not sent to the newer domain.
const CANONICAL_HOSTS = new Set(['myhai.org', 'sudheerkumargandiboyana.com']);

module.exports = function canonicalHTTPS(req, res, next) {
  const host = req.hostname;
  if (CANONICAL_HOSTS.has(host) && req.get('x-forwarded-proto') === 'http') {
    return res.redirect(308, `https://${host}${req.originalUrl}`);
  }
  next();
};
