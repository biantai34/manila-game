import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function generateToken() {
  return crypto.randomBytes(24).toString('base64url');
}

export function generateRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return code;
}

export function generateRoundRng(roomId, round) {
  const serverSeed = crypto.randomBytes(32).toString('hex');
  const publicSalt = crypto.randomBytes(16).toString('hex');
  const rngCommitment = sha256Hex(serverSeed);
  const { windDie, tideDie, hmac } = deriveDice(serverSeed, roomId, round, publicSalt);
  return { serverSeed, publicSalt, rngCommitment, windDie, tideDie, hmac };
}

export function deriveDice(serverSeed, roomId, round, publicSalt) {
  const hmac = crypto
    .createHmac('sha256', serverSeed)
    .update(`${roomId}:${round}:${publicSalt}`)
    .digest('hex');
  const windDie = (parseInt(hmac.slice(0, 8), 16) % 6) + 1;
  const tideDie = (parseInt(hmac.slice(8, 16), 16) % 6) + 1;
  return { windDie, tideDie, hmac };
}

export function deriveRollDice(serverSeed, roomId, round, publicSalt, rollNumber) {
  const dice = [];
  for (let i = 0; i < 3; i++) {
    const h = crypto
      .createHmac('sha256', serverSeed)
      .update(`${roomId}:${round}:${publicSalt}:${rollNumber}:${i}`)
      .digest('hex');
    dice.push((parseInt(h.slice(0, 8), 16) % 6) + 1);
  }
  return dice;
}

export function isPrivateOrReservedIp(ip) {
  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.169.254
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (family === 6) {
    const norm = ip.toLowerCase();
    if (norm === '::' || norm === '::1') return true;
    if (norm.startsWith('fc') || norm.startsWith('fd')) return true; // ULA
    if (norm.startsWith('fe80:')) return true; // link-local
    if (norm.startsWith('::ffff:')) {
      const mapped = norm.slice(7);
      if (net.isIP(mapped) === 4) return isPrivateOrReservedIp(mapped);
    }
    return false;
  }
  return true;
}

export async function validateWebhookUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null || rawUrl === '') return null;
  if (typeof rawUrl !== 'string' || rawUrl.length > 500) {
    throw new Error('webhookUrl must be a valid HTTP(S) URL under 500 characters');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('webhookUrl is not a valid URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('webhookUrl must use http or https protocol');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('webhookUrl cannot target localhost or internal hostnames');
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('webhookUrl cannot target private or link-local IP addresses');
    }
    return parsed.toString();
  }
  // DNS resolution check to prevent DNS rebinding / metadata hostname bypass
  try {
    const results = await dns.lookup(host, { all: true });
    if (!results.length) {
      throw new Error('webhookUrl hostname could not be resolved');
    }
    for (const entry of results) {
      if (isPrivateOrReservedIp(entry.address)) {
        throw new Error('webhookUrl resolves to a disallowed private or link-local IP');
      }
    }
  } catch (err) {
    if (err.message.startsWith('webhookUrl')) throw err;
    throw new Error('webhookUrl hostname failed DNS validation');
  }
  return parsed.toString();
}
