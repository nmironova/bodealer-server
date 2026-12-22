'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');
const bearerToken = /^[A-Za-z0-9._~+/-]+=*$/;
const digest = (value) => createHash('sha256').update(value, 'utf8').digest();

function matchesToken(req, expected) {
  const authorization = req.headers.authorization;
  const match = typeof authorization === 'string'
    ? /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(authorization) : null;
  return Boolean(match && expected && timingSafeEqual(digest(match[1]), expected));
}

function unauthorized(res, cacheControl = 'no-store') {
  res.set('WWW-Authenticate', 'Bearer');
  res.set('Cache-Control', cacheControl);
  return res.status(401).json({ error: 'Unauthorized' });
}

function createTokenAuth(env = process.env, excludedToken) {
  const token = env.BACKEND_API_TOKEN || '';
  const excluded = excludedToken ? digest(excludedToken) : null;
  if (!token.trim()) {
    if (env.NODE_ENV === 'production') {
      throw new Error('BACKEND_API_TOKEN is required in production');
    }
    return (req, res, next) => matchesToken(req, excluded) &&
      !(req.method === 'GET' && req.path === '/health') ? unauthorized(res) : next();
  }
  if (!bearerToken.test(token)) {
    throw new Error('BACKEND_API_TOKEN must be a Bearer token without whitespace');
  }
  const expected = digest(token);
  return (req, res, next) => {
    if (req.method === 'GET' && req.path === '/health') return next();
    if (!matchesToken(req, expected)) return unauthorized(res);
    next();
  };
}

function createAdminAuth(env) {
  const token = env.ADMIN_BACKEND_API_TOKEN || '';
  if (token && !bearerToken.test(token)) {
    throw new Error('ADMIN_BACKEND_API_TOKEN must be a Bearer token without whitespace');
  }
  const expected = token ? digest(token) : null;
  if (expected && timingSafeEqual(expected, digest(env.BACKEND_API_TOKEN || ''))) {
    throw new Error('Admin and beta backend tokens must be different');
  }
  return (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (!matchesToken(req, expected)) return unauthorized(res, 'private, no-store');
    next();
  };
}

module.exports = { createTokenAuth, createAdminAuth };
