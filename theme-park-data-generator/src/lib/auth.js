'use strict';

/**
 * Bearer-token access control.
 *
 * The generator is published straight to the internet behind a reverse proxy,
 * so it checks its own callers. Two scopes, two tokens:
 *
 *   app     GENERATOR_TOKEN         live API, /ws, /api/control/*, /api/stats.
 *                                   Held by the Cloudera AI application, which
 *                                   adds it server-side; browsers never see it.
 *   ingest  GENERATOR_INGEST_TOKEN  /api/export/* only — read the change feed.
 *                                   Held by the NiFi flow. A leaked ingest token
 *                                   can copy data but cannot drive the park.
 *
 * Accepted as `Authorization: Bearer <token>` or `X-Generator-Token: <token>`.
 * The second exists for NiFi: a sensitive parameter must be a property's whole
 * value, so "Bearer #{token}" cannot be written there.
 *
 * Fails closed. A scope whose token is unset answers 503 rather than letting
 * the request through; GENERATOR_AUTH=off disables the check for local
 * development only.
 */

const crypto = require('crypto');

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

/** Constant-time comparison; hashing first makes the lengths equal. */
function tokenMatches(presented, expected) {
  if (!presented || !expected) return false;
  return crypto.timingSafeEqual(digest(presented), digest(expected));
}

function presentedToken(headers) {
  const auth = headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (m) return m[1].trim();
  const direct = headers['x-generator-token'];
  return direct ? String(direct).trim() : '';
}

class Auth {
  /**
   * @param {object} opts
   * @param {boolean} opts.enabled
   * @param {string}  opts.appToken
   * @param {string}  opts.ingestToken
   */
  constructor({ enabled = true, appToken = '', ingestToken = '' } = {}) {
    this.enabled = enabled;
    this.tokens = { app: appToken || '', ingest: ingestToken || '' };
    this.stats = { allowed: 0, denied: 0 };
  }

  static fromConfig(config) {
    return new Auth(config.auth);
  }

  /** Startup lines for the log. Never prints a token. */
  describe() {
    if (!this.enabled) return ['auth       OFF (GENERATOR_AUTH=off) — every route is open'];
    return Object.entries(this.tokens).map(([scope, token]) =>
      `auth ${scope.padEnd(6)} ${token ? 'token set' : 'NO TOKEN — requests in this scope are refused'}`);
  }

  /**
   * Check a request's headers against a scope.
   * @returns {{ok: true} | {ok: false, status: number, error: string}}
   */
  check(scope, headers) {
    if (!this.enabled) return { ok: true };
    const expected = this.tokens[scope];
    if (!expected) {
      this.stats.denied += 1;
      return { ok: false, status: 503, error: `${scope} access is not configured on this generator` };
    }
    if (!tokenMatches(presentedToken(headers), expected)) {
      this.stats.denied += 1;
      return { ok: false, status: 401, error: 'Missing or invalid token' };
    }
    this.stats.allowed += 1;
    return { ok: true };
  }

  /** Express middleware for one scope. */
  require(scope) {
    return (req, res, next) => {
      const result = this.check(scope, req.headers);
      if (result.ok) return next();
      res.set('WWW-Authenticate', 'Bearer');
      return res.status(result.status).json({ error: result.error });
    };
  }
}

module.exports = { Auth, tokenMatches, presentedToken };
