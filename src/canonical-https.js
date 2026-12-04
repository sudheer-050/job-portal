'use strict';
// Upgrade plain-http requests to https on each public hostname, keeping the same host,
// so both myhai.org and the portfolio domain keep working.
const CANONICAL_HOSTS = new Set(['myhai.org', 'sudheerkumargandiboyana.com']);
module.exports = function canonicalHTTPS(req, res, next) {
  const hostname = req.hostname;
  if (CANONICAL_HOSTS.has(hostname) && req.get('x-forwarded-proto') === 'http') {
    return res.redirect(308, 'https://' + hostname + req.originalUrl);
  }
  next();
};
