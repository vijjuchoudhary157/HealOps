const net = require('net');
const dns = require('dns');
const https = require('https');

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
];

const BLOCKED_EXACT_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let val = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    val = (val * 256) + num;
  }
  return val >>> 0;
}

function inCidrV4(ipInt, networkIp, prefixLen) {
  const netInt = ipv4ToInt(networkIp);
  if (netInt === null || ipInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

const BLOCKED_V4_CIDRS = [
  ['0.0.0.0', 8],       // Current / unspecified network
  ['10.0.0.0', 8],      // RFC 1918 private
  ['100.64.0.0', 10],   // RFC 6598 CGNAT
  ['127.0.0.0', 8],     // Loopback
  ['169.254.0.0', 16],  // Link-local & AWS/Azure/GCP metadata
  ['172.16.0.0', 12],   // RFC 1918 private
  ['192.0.0.0', 24],    // IETF protocol assignments
  ['192.0.2.0', 24],    // TEST-NET-1 documentation
  ['192.88.99.0', 24],  // 6to4 relay anycast
  ['192.168.0.0', 16],  // RFC 1918 private
  ['198.18.0.0', 15],   // Benchmarking
  ['198.51.100.0', 24], // TEST-NET-2 documentation
  ['203.0.113.0', 24],  // TEST-NET-3 documentation
  ['224.0.0.0', 4],     // Multicast (224.0.0.0 - 239.255.255.255)
  ['240.0.0.0', 4],     // Reserved & broadcast (240.0.0.0 - 255.255.255.255)
];

function isBlockedIpv4(ip) {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;
  return BLOCKED_V4_CIDRS.some(([netIp, prefix]) => inCidrV4(ipInt, netIp, prefix));
}

function intToIpv4(val) {
  const u = val >>> 0;
  return `${(u >>> 24) & 0xff}.${(u >>> 16) & 0xff}.${(u >>> 8) & 0xff}.${u & 0xff}`;
}

/**
 * Expand an IPv6 address (including dotted IPv4-mapped tails) into 8 16-bit integers.
 * Returns null if invalid.
 */
function parseIpv6Groups(rawIp) {
  if (typeof rawIp !== 'string') return null;
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  if (!ip || ip.includes('%')) return null;

  // Handle embedded IPv4 tail if present
  const lastColon = ip.lastIndexOf(':');
  if (ip.includes('.') && lastColon !== -1) {
    const v4Part = ip.slice(lastColon + 1);
    const v4Int = ipv4ToInt(v4Part);
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segStr) => {
    if (!segStr) return [];
    const segs = segStr.split(':');
    const out = [];
    for (const s of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
      out.push(parseInt(s, 16));
    }
    return out;
  };

  let groups;
  if (doubleColonParts.length === 2) {
    const left = parseSegmentList(doubleColonParts[0]);
    const right = parseSegmentList(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    groups = parseSegmentList(ip);
    if (!groups || groups.length !== 8) return null;
  }

  return groups;
}

function isBlockedIpv6(ip) {
  const g = parseIpv6Groups(ip);
  if (!g) return true;

  // ::/128 (unspecified)
  if (g.every((v) => v === 0)) return true;

  // ::1/128 (loopback)
  if (g.slice(0, 7).every((v) => v === 0) && g[7] === 1) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6) or ::/96 (IPv4-compatible IPv6)
  const isV4Mapped = g.slice(0, 5).every((v) => v === 0) && g[5] === 0xffff;
  const isV4Compat = g.slice(0, 6).every((v) => v === 0);
  if (isV4Mapped || isV4Compat) {
    const embeddedV4 = intToIpv4(((g[6] << 16) | g[7]) >>> 0);
    return isBlockedIpv4(embeddedV4);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix -> check embedded IPv4)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const embeddedV4 = intToIpv4(((g[6] << 16) | g[7]) >>> 0);
    if (isBlockedIpv4(embeddedV4)) return true;
  }

  // 64:ff9b:1::/48 (NAT64 local-use)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;

  // 100::/64 (discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  // 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  // 2001:2::/48 (benchmarking)
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) return true;

  // 2001:10::/28 (ORCHID)
  if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return true;

  // 2002::/16 (6to4 -> extract IPv4 from g[1] and g[2])
  if (g[0] === 0x2002) {
    const embeddedV4 = intToIpv4(((g[1] << 16) | g[2]) >>> 0);
    if (isBlockedIpv4(embeddedV4)) return true;
  }

  // fc00::/7 (Unique Local Address)
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (Link-Local)
  if ((g[0] & 0xffc0) === 0xfe80) return true;

  // fec0::/10 (Deprecated Site-Local)
  if ((g[0] & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (Multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

function isBlockedIp(ip) {
  if (typeof ip !== 'string') return true;
  const bare = ip.trim().replace(/^\[|\]$/g, '');
  const family = net.isIP(bare);
  if (family === 4) return isBlockedIpv4(bare);
  if (family === 6) return isBlockedIpv6(bare);
  return true;
}

function createSsrfError(message, code = 'SSRF_BLOCKED') {
  const err = new Error(message);
  err.code = code;
  err.statusCode = 400;
  return err;
}

/**
 * Validate URL structure strictly (HTTPS only, port 443 only, no credentials, no private/local hosts).
 */
function validateTargetUrlSyntax(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw createSsrfError('Target URL is required', 'INVALID_URL');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 2048) {
    throw createSsrfError('Target URL exceeds maximum length of 2048 characters', 'INVALID_URL');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw createSsrfError('Invalid URL format', 'INVALID_URL');
  }

  if (parsed.protocol !== 'https:') {
    throw createSsrfError('Only HTTPS URLs are allowed for application monitoring', 'UNSAFE_PROTOCOL');
  }

  if (parsed.username || parsed.password) {
    throw createSsrfError('URLs with embedded credentials are not permitted', 'CREDENTIALS_NOT_ALLOWED');
  }

  if (parsed.port !== '' && parsed.port !== '443') {
    throw createSsrfError('Only default HTTPS port 443 is permitted', 'PORT_NOT_ALLOWED');
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost || rawHost.includes('%')) {
    throw createSsrfError('Target hostname is missing or contains forbidden zone identifiers', 'INVALID_HOST');
  }

  const bareHost = rawHost.replace(/^\[|\]$/g, '');
  if (
    BLOCKED_EXACT_HOSTNAMES.has(bareHost) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => bareHost.endsWith(suffix))
  ) {
    throw createSsrfError(`Destination host '${bareHost}' is blocked for SSRF protection`, 'SSRF_BLOCKED');
  }

  const ipFamily = net.isIP(bareHost);
  if (ipFamily !== 0) {
    if (isBlockedIp(bareHost)) {
      throw createSsrfError(`IP destination '${bareHost}' is in a restricted/private range`, 'SSRF_BLOCKED');
    }
  } else {
    // Reject single-label hostnames without TLD or numeric/hex host aliases
    if (!bareHost.includes('.')) {
      throw createSsrfError('Single-label internal hostnames are not permitted', 'SSRF_BLOCKED');
    }
  }

  return {
    parsed,
    normalizedUrl: parsed.toString(),
    origin: parsed.origin,
    hostname: bareHost,
    hostHeader: parsed.host,
  };
}

/**
 * Resolve DNS and ensure EVERY resolved IP is public before connecting.
 */
async function resolveAndValidateHost(hostname, dnsLookupFn = dns.promises.lookup) {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const ipFamily = net.isIP(bare);
  if (ipFamily !== 0) {
    if (isBlockedIp(bare)) {
      throw createSsrfError(`Destination IP '${bare}' is blocked for SSRF protection`, 'SSRF_BLOCKED');
    }
    const entry = { address: bare, family: ipFamily };
    return { addresses: [entry], primary: entry };
  }

  let records;
  try {
    records = await dnsLookupFn(bare, { all: true, verbatim: true });
  } catch (err) {
    const dnsErr = new Error(`DNS resolution failed for '${bare}': ${err.message}`);
    dnsErr.code = err.code || 'ENOTFOUND';
    dnsErr.failureType = 'DNSResolutionFailure';
    throw dnsErr;
  }

  if (!Array.isArray(records) || records.length === 0) {
    const dnsErr = new Error(`DNS resolution returned no addresses for '${bare}'`);
    dnsErr.code = 'ENODATA';
    dnsErr.failureType = 'DNSResolutionFailure';
    throw dnsErr;
  }

  for (const rec of records) {
    if (!rec || !rec.address || isBlockedIp(rec.address)) {
      throw createSsrfError(
        `Resolved address '${rec?.address || 'unknown'}' for '${bare}' is in a blocked/private network range`,
        'SSRF_BLOCKED'
      );
    }
  }

  // Prefer IPv4 primary when available for consistent connectivity while validating all records
  const preferred = records.find((r) => r.family === 4) || records[0];
  return {
    addresses: records.map((r) => ({ address: r.address, family: r.family || net.isIP(r.address) })),
    primary: { address: preferred.address, family: preferred.family || net.isIP(preferred.address) },
  };
}

/**
 * Perform an HTTPS request pinned strictly to DNS-validated public IP addresses,
 * with TLS verification enabled, redirects disabled, strict connect + total timeouts,
 * bounded response reading, and zero secret header forwarding.
 */
async function pinnedHttpsRequest({
  url,
  method = 'GET',
  connectTimeoutMs = 4000,
  totalTimeoutMs = 7000,
  maxResponseBytes = 4096,
  readBody = false,
  dnsLookupFn = dns.promises.lookup,
  httpsModule = https,
}) {
  const { parsed, hostname, hostHeader } = validateTargetUrlSyntax(url);
  const { addresses, primary } = await resolveAndValidateHost(hostname, dnsLookupFn);

  const pinnedLookup = (reqHost, options, callback) => {
    let cb = callback;
    let opts = options;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (reqHost.toLowerCase().replace(/^\[|\]$/g, '') !== hostname) {
      return cb(createSsrfError('Unexpected hostname mismatch during pinned connection', 'SSRF_BLOCKED'));
    }
    if (opts && opts.all) {
      return cb(null, addresses);
    }
    return cb(null, primary.address, primary.family);
  };

  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    let settled = false;
    let connectTimer = null;
    let totalTimer = null;
    let connected = false;

    const cleanupTimers = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (totalTimer) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    };

    const succeed = (result) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve(result);
    };

    const req = httpsModule.request(
      {
        protocol: 'https:',
        hostname: parsed.hostname,
        port: 443,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        lookup: pinnedLookup,
        servername: net.isIP(hostname) ? undefined : hostname,
        rejectUnauthorized: true,
        agent: false,
        headers: {
          Host: hostHeader,
          'User-Agent': 'HealOps-Monitor/1.0',
          Accept: 'text/plain, application/json, */*;q=0.5',
          Connection: 'close',
        },
      },
      (res) => {
        const elapsedMs = Date.now() - startedAt;
        const authorized = typeof res.socket?.authorized === 'boolean' ? res.socket.authorized : true;
        const resolvedIp = res.socket?.remoteAddress || primary.address;

        if (!readBody) {
          res.destroy();
          return succeed({
            statusCode: res.statusCode,
            headers: res.headers,
            body: '',
            responseTimeMs: elapsedMs,
            resolvedIp,
            tlsAuthorized: authorized,
          });
        }

        const chunks = [];
        let totalLen = 0;

        res.on('data', (chunk) => {
          totalLen += chunk.length;
          if (totalLen > maxResponseBytes) {
            res.destroy();
            return fail(
              createSsrfError(
                `Response exceeded maximum allowed verification size (${maxResponseBytes} bytes)`,
                'RESPONSE_TOO_LARGE'
              )
            );
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          succeed({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
            responseTimeMs: elapsedMs,
            resolvedIp,
            tlsAuthorized: authorized,
          });
        });

        res.on('error', (err) => {
          if (!settled) fail(err);
        });
      }
    );

    req.on('socket', (socket) => {
      if (socket.connecting && !connected) {
        connectTimer = setTimeout(() => {
          const timeoutErr = new Error(`TCP/TLS connection timed out after ${connectTimeoutMs}ms`);
          timeoutErr.code = 'ETIMEDOUT';
          timeoutErr.failureType = 'ConnectionTimeout';
          req.destroy(timeoutErr);
        }, connectTimeoutMs);
      }

      socket.once('secureConnect', () => {
        connected = true;
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      });

      socket.once('connect', () => {
        connected = true;
      });
    });

    totalTimer = setTimeout(() => {
      const timeoutErr = new Error(`HTTP request timed out after ${totalTimeoutMs}ms`);
      timeoutErr.code = 'ETIMEDOUT';
      timeoutErr.failureType = 'ConnectionTimeout';
      req.destroy(timeoutErr);
    }, totalTimeoutMs);

    req.on('error', (err) => {
      fail(err);
    });

    req.end();
  });
}

module.exports = {
  ipv4ToInt,
  isBlockedIpv4,
  parseIpv6Groups,
  isBlockedIpv6,
  isBlockedIp,
  validateTargetUrlSyntax,
  resolveAndValidateHost,
  pinnedHttpsRequest,
};
