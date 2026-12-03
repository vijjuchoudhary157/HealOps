const ssrfGuard = require('./ssrfGuard.service');

const FAILURE_SEVERITY_MAP = {
  WebsiteDown: 'critical',
  ConnectionTimeout: 'critical',
  DNSResolutionFailure: 'critical',
  TLSValidationFailure: 'critical',
  HTTPServerError: 'critical',
  SSRFBlocked: 'critical',
  UnexpectedHTTPStatus: 'warning',
  HighResponseTime: 'warning',
};

function classifyRequestError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');

  if (
    [
      'SSRF_BLOCKED',
      'UNSAFE_PROTOCOL',
      'CREDENTIALS_NOT_ALLOWED',
      'PORT_NOT_ALLOWED',
      'INVALID_HOST',
      'INVALID_URL',
      'RESPONSE_TOO_LARGE',
    ].includes(code)
  ) {
    return 'SSRFBlocked';
  }

  if (err?.failureType === 'DNSResolutionFailure' || ['ENOTFOUND', 'EAI_AGAIN', 'ENODATA'].includes(code)) {
    return 'DNSResolutionFailure';
  }

  if (
    [
      'CERT_HAS_EXPIRED',
      'CERT_NOT_YET_VALID',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'SELF_SIGNED_CERT_IN_CHAIN',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'HOSTNAME_MISMATCH',
      'ERR_TLS_HANDSHAKE_TIMEOUT',
    ].includes(code) ||
    code.startsWith('ERR_TLS_') ||
    /certificate|tls|ssl handshake|altname/i.test(msg)
  ) {
    return 'TLSValidationFailure';
  }

  if (
    err?.failureType === 'ConnectionTimeout' ||
    ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ABORT_ERR'].includes(code)
  ) {
    return 'ConnectionTimeout';
  }

  return 'WebsiteDown';
}

/**
 * Perform a real HTTPS health probe using SSRF-protected DNS pinning & TLS validation.
 */
async function performHttpCheck(app, requestOverrides = {}) {
  const expectedStatus = Number(app.expected_status) || 200;
  const thresholdMs = Number(app.response_time_threshold_ms) || 2000;
  const totalTimeoutMs = Math.min(Math.max(thresholdMs + 2500, 5000), 8000);
  const startedAt = Date.now();

  try {
    const resp = await ssrfGuard.pinnedHttpsRequest({
      url: app.target_url,
      method: 'GET',
      connectTimeoutMs: 4000,
      totalTimeoutMs,
      readBody: false,
      ...requestOverrides,
    });

    const { statusCode, responseTimeMs, resolvedIp, tlsAuthorized } = resp;

    if (statusCode >= 500 && statusCode !== expectedStatus) {
      return {
        success: false,
        degraded: false,
        statusCode,
        responseTimeMs,
        resolvedIp,
        tlsAuthorized,
        failureType: 'HTTPServerError',
        errorMessage: `Endpoint returned HTTP ${statusCode} (expected ${expectedStatus})`,
      };
    }

    if (statusCode !== expectedStatus) {
      const redirectNote =
        statusCode >= 300 && statusCode < 400
          ? ' (automatic redirects are disabled for SSRF safety)'
          : '';
      return {
        success: false,
        degraded: false,
        statusCode,
        responseTimeMs,
        resolvedIp,
        tlsAuthorized,
        failureType: 'UnexpectedHTTPStatus',
        errorMessage: `Endpoint returned HTTP ${statusCode} instead of expected ${expectedStatus}${redirectNote}`,
      };
    }

    if (responseTimeMs > thresholdMs) {
      return {
        success: true,
        degraded: true,
        statusCode,
        responseTimeMs,
        resolvedIp,
        tlsAuthorized,
        failureType: 'HighResponseTime',
        errorMessage: `Response time ${responseTimeMs}ms exceeded threshold ${thresholdMs}ms (HTTP ${statusCode})`,
      };
    }

    return {
      success: true,
      degraded: false,
      statusCode,
      responseTimeMs,
      resolvedIp,
      tlsAuthorized,
      failureType: null,
      errorMessage: null,
    };
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    const failureType = classifyRequestError(err);
    return {
      success: false,
      degraded: false,
      statusCode: null,
      responseTimeMs: elapsedMs,
      resolvedIp: null,
      tlsAuthorized: failureType === 'TLSValidationFailure' ? false : null,
      failureType,
      errorMessage: err.message || `${failureType} during HTTPS check`,
    };
  }
}

/**
 * Verify website ownership by fetching the expected verification token over public HTTPS
 * at <origin>/.well-known/healops-verification.txt using strict SSRF + TLS validation.
 */
async function verifyOriginOwnership(app, requestOverrides = {}) {
  const { origin } = ssrfGuard.validateTargetUrlSyntax(app.target_url);
  const verificationUrl = `${origin}/.well-known/healops-verification.txt`;

  try {
    const resp = await ssrfGuard.pinnedHttpsRequest({
      url: verificationUrl,
      method: 'GET',
      connectTimeoutMs: 4000,
      totalTimeoutMs: 6000,
      maxResponseBytes: 4096,
      readBody: true,
      ...requestOverrides,
    });

    if (resp.statusCode !== 200) {
      return {
        verified: false,
        verificationUrl,
        statusCode: resp.statusCode,
        reason: `Verification URL returned HTTP ${resp.statusCode}; expected HTTP 200 containing the verification token`,
      };
    }

    const lines = String(resp.body || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const matched = lines.includes(app.verification_token);
    if (!matched) {
      return {
        verified: false,
        verificationUrl,
        statusCode: resp.statusCode,
        reason: 'Verification token was not found in /.well-known/healops-verification.txt',
      };
    }

    return {
      verified: true,
      verificationUrl,
      statusCode: resp.statusCode,
      reason: 'Ownership token verified over HTTPS',
    };
  } catch (err) {
    return {
      verified: false,
      verificationUrl,
      statusCode: null,
      reason: `Verification probe failed: ${err.message}`,
    };
  }
}

module.exports = {
  FAILURE_SEVERITY_MAP,
  classifyRequestError,
  performHttpCheck,
  verifyOriginOwnership,
};
