import { createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(password, salt, 32).toString('hex')}`;
}

// Off the main thread, so that many sign-ins at once do not hold up every other request.
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [saltHex, hashHex] = stored.split(':');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await promisify<string, Buffer, number, Buffer>(scrypt)(password, Buffer.from(saltHex, 'hex'), 32);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// Checked when nobody has the email, so that the answer takes as long as for a wrong password.
export const NOBODY = hashPassword(randomBytes(16).toString('hex'));

const COMMON = /^(pass(word|w0rd|code)|p[a@]ss?w[o0]rd|qwert\w*|asdf\w*|zxcv\w*|1q2w3e\w*|abc+|abcd\w*|welcome|admin(istrator)?|iloveyou|letmein|sunshine|princess|football|cricket|baseball|monkey|dragon|master|superman|srilanka|colombo|dineflow|restaurant|hotel|changeme|secret)?[\d\W_]*$/i;
export function passwordProblem(password: unknown, own: (string | undefined)[] = [], min = 8): 'password_too_short' | 'password_too_common' | undefined {
  if (typeof password !== 'string' || password.length < min) return 'password_too_short';
  const bare = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
  const mine = own.flatMap(o => (o ? [o, o.split('@')[0]!] : [])).map(bare).filter(o => o.length > 2);
  // Numbers and signs alone are tried first by anyone who guesses, unless there are very many.
  if ((COMMON.test(password) && !/^[\d\W_]{14,}$/.test(password)) || /^(.)\1+$/.test(password) || mine.includes(bare(password))) return 'password_too_common';
  return undefined;
}

// Given to a device once someone has signed in there. It opens nothing: it only means that strangers
// guessing at an account cannot lock out the devices its owner already uses.
const deviceSeal = (id: string, userId: string, secret: string) => createHmac('sha256', secret).update(`device|${id}|${userId}`).digest('base64url');
export const newDevice = (userId: string, secret: string) => { const id = randomBytes(9).toString('base64url'); return `${id}.${deviceSeal(id, userId, secret)}`; };
export function isDevice(device: unknown, userId: string, secret: string): device is string {
  if (typeof device !== 'string') return false;
  const [id = '', seal = ''] = device.split('.'), given = Buffer.from(seal), expected = Buffer.from(deviceSeal(id, userId, secret));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface Claims {
  sub: string;
  tid: string | null;
  // When the person actually signed in (milliseconds). Carried unchanged through refreshes.
  sat: number;
  exp: number;
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function signToken(claims: Claims, secret: string): string {
  const body = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(JSON.stringify(claims))}`;
  return `${body}.${b64(createHmac('sha256', secret).update(body).digest())}`;
}

export function verifyToken(token: string, secret: string, now = Date.now()): Claims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const body = `${parts[0]}.${parts[1]}`;
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as Claims;
    return claims.exp * 1000 > now ? claims : null;
  } catch {
    return null;
  }
}
