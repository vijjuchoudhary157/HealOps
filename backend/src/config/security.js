const crypto = require('crypto');
const k8sClient = require('../services/k8sClient.service');

const INSECURE_JWT_PLACEHOLDERS = new Set([
  'secret',
  'your_jwt_secret_here',
  '<YOUR_RANDOM_JWT_SECRET>',
  '<YOUR_STRONG_RANDOM_JWT_SECRET_MIN_32_CHARS>',
  'changeme',
  'default_secret',
]);

const INSECURE_INVITE_PLACEHOLDERS = new Set([
  'your_registration_invite_code_here',
  '<YOUR_REGISTRATION_INVITE_CODE>',
  'changeme',
  'invite123',
  'healops',
  'password',
  '123456',
]);

/**
 * Detect whether the backend is running in a serverless runtime (Vercel Functions)
 */
function isServerlessRuntime(env = process.env) {
  return env.VERCEL === '1' || Boolean(env.VERCEL_ENV) || Boolean(env.AWS_LAMBDA_FUNCTION_NAME);
}

/**
 * Detect whether the backend is running in a cloud deployment (e.g. Vercel or Render)
 */
function isCloudDeployment(env = process.env) {
  const deployEnv = (env.DEPLOYMENT_ENV || '').trim().toLowerCase();
  if (deployEnv === 'cloud') return true;
  if (deployEnv === 'docker-compose' || deployEnv === 'local' || deployEnv === 'kubernetes') {
    return false;
  }
  return (
    env.RENDER === 'true' ||
    Boolean(env.RENDER_SERVICE_ID) ||
    env.VERCEL === '1' ||
    Boolean(env.VERCEL_ENV) ||
    Boolean(env.VERCEL_URL)
  );
}

/**
 * Resolve the honest runtime deployment environment identifier
 */
function getDeploymentEnvironment(env = process.env) {
  if (k8sClient.isK8sAvailable()) {
    return 'kubernetes';
  }
  const explicit = (env.DEPLOYMENT_ENV || '').trim().toLowerCase();
  if (explicit === 'cloud' || explicit === 'docker-compose' || explicit === 'kubernetes') {
    return explicit;
  }
  if (
    env.RENDER === 'true' ||
    Boolean(env.RENDER_SERVICE_ID) ||
    env.VERCEL === '1' ||
    Boolean(env.VERCEL_ENV) ||
    Boolean(env.VERCEL_URL)
  ) {
    return 'cloud';
  }
  return 'docker-compose';
}

/**
 * Resolve non-sensitive cloud platform identifier for authenticated diagnostics
 */
function getCloudPlatform(env = process.env) {
  if (k8sClient.isK8sAvailable()) return 'kubernetes';
  if (env.VERCEL === '1' || Boolean(env.VERCEL_ENV) || Boolean(env.VERCEL_URL)) return 'vercel';
  if (env.RENDER === 'true' || Boolean(env.RENDER_SERVICE_ID)) return 'render';
  if ((env.DEPLOYMENT_ENV || '').trim().toLowerCase() === 'cloud') return 'cloud';
  return 'docker-compose';
}

/**
 * Parse comma-separated CORS_ORIGIN environment variable
 */
function parseAllowedOrigins(env = process.env) {
  const raw = (env.CORS_ORIGIN || '').trim();
  if (!raw) return [];
  return raw
    .split(',')
    .map(origin => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

/**
 * Determine whether registration requires an operator invite code
 */
function isInviteCodeRequired(env = process.env) {
  if (isCloudDeployment(env)) return true;
  return Boolean((env.REGISTRATION_INVITE_CODE || '').trim());
}

/**
 * Constant-time SHA-256 digest comparison (prevents timing & length leaks)
 */
function safeTokenCompare(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const digestA = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Validate a registration invite code against REGISTRATION_INVITE_CODE
 */
function verifyRegistrationInviteCode(providedCode, env = process.env) {
  const expected = (env.REGISTRATION_INVITE_CODE || '').trim();
  const isCloud = isCloudDeployment(env);

  if (!expected) {
    if (isCloud) {
      return {
        valid: false,
        status: 503,
        message: 'Registration is unavailable: invite code policy is not configured on this server.',
      };
    }
    return { valid: true };
  }

  if (typeof providedCode !== 'string' || !providedCode.trim()) {
    return {
      valid: false,
      status: 403,
      message: 'An operator registration invite code is required for this deployment.',
    };
  }

  if (!safeTokenCompare(providedCode.trim(), expected)) {
    return {
      valid: false,
      status: 403,
      message: 'Invalid registration invite code. Please check your code or contact an administrator.',
    };
  }

  return { valid: true };
}

/**
 * Validate mandatory security configuration at startup
 */
function validateSecurityConfig(env = process.env) {
  const isCloud = isCloudDeployment(env);
  const isProd = env.NODE_ENV === 'production';
  const rawSecret = env.JWT_SECRET ? env.JWT_SECRET.trim() : '';

  if (isCloud || isProd) {
    if (!rawSecret) {
      throw new Error(
        'Missing mandatory JWT_SECRET environment variable. Refusing to start without a configured JWT secret.'
      );
    }
    if (isCloud && INSECURE_JWT_PLACEHOLDERS.has(rawSecret)) {
      throw new Error(
        'Insecure placeholder JWT_SECRET detected in cloud deployment. Configure a strong random JWT_SECRET.'
      );
    }
    if (isCloud && rawSecret.length < 16) {
      throw new Error(
        'JWT_SECRET is too short for cloud deployment. Configure a secret of at least 16 characters.'
      );
    }
  }

  if (isCloud) {
    const rawInvite = env.REGISTRATION_INVITE_CODE ? env.REGISTRATION_INVITE_CODE.trim() : '';
    if (!rawInvite) {
      throw new Error(
        'Missing mandatory REGISTRATION_INVITE_CODE environment variable for cloud deployment.'
      );
    }
    if (INSECURE_INVITE_PLACEHOLDERS.has(rawInvite.toLowerCase())) {
      throw new Error(
        'Insecure placeholder REGISTRATION_INVITE_CODE detected in cloud deployment. Configure a strong invite code.'
      );
    }
    if (rawInvite.length < 12) {
      throw new Error(
        'REGISTRATION_INVITE_CODE is too short for cloud deployment. Configure an invite code of at least 12 characters.'
      );
    }
  }
}

/**
 * Retrieve the JWT signing/verification secret consistently
 */
function getJwtSecret(env = process.env) {
  const isCloud = isCloudDeployment(env);
  const isProd = env.NODE_ENV === 'production';
  const rawSecret = env.JWT_SECRET ? env.JWT_SECRET.trim() : '';

  if (rawSecret) {
    if (isCloud && INSECURE_JWT_PLACEHOLDERS.has(rawSecret)) {
      throw new Error('Insecure placeholder JWT_SECRET is not permitted in cloud deployment.');
    }
    return rawSecret;
  }

  if (isCloud || isProd) {
    throw new Error('Missing mandatory JWT_SECRET environment variable.');
  }

  // Fallback allowed strictly for local non-production / test convenience
  return 'secret';
}

module.exports = {
  INSECURE_JWT_PLACEHOLDERS,
  INSECURE_INVITE_PLACEHOLDERS,
  isServerlessRuntime,
  isCloudDeployment,
  getDeploymentEnvironment,
  getCloudPlatform,
  parseAllowedOrigins,
  isInviteCodeRequired,
  safeTokenCompare,
  verifyRegistrationInviteCode,
  validateSecurityConfig,
  getJwtSecret,
};
