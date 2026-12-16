import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { LocalAccount } from './config.ts';

/** Minimum length of a local password. */
export const MIN_PASSWORD_LENGTH = 12;

const N = 16_384;
const R = 8;
const P = 1;
const KEY_LENGTH = 64;
const PREFIX = 'scrypt';
const HASH_FORMAT = /^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/;

function derive(password: string, salt: Buffer, n: number, r: number, p: number, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, length, { N: n, r, p, maxmem: 256 * n * r }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

/** `scrypt$N$r$p$salt$hash` with a random salt; the plain password cannot be recovered from it. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, N, R, P, KEY_LENGTH);
  return [PREFIX, N, R, P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export function isPasswordHash(value: unknown): value is string {
  return typeof value === 'string' && HASH_FORMAT.test(value);
}

/** Checks a password against a hash from hashPassword with a timing-safe comparison. */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (!isPasswordHash(hash)) return false;
  const [, n, r, p, salt, key] = hash.split('$');
  const expected = Buffer.from(key, 'base64url');
  try {
    const actual = await derive(password, Buffer.from(salt, 'base64url'), Number(n), Number(r), Number(p), expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** A random password of 24 characters (144 bits). */
export function randomPassword(): string {
  return randomBytes(18).toString('base64url');
}

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Whether `password` is the password of the account (a hash, or a plain legacy password compared in constant time). */
export async function accountPasswordOk(account: LocalAccount, password: string): Promise<boolean> {
  if (account.passwordHash) return verifyPassword(password, account.passwordHash);
  return account.password !== undefined && timingSafeEqual(sha256(password), sha256(account.password));
}

/** The account with a plain password replaced by its hash (an account that has a hash is returned unchanged). */
export async function hashedAccount(account: LocalAccount): Promise<LocalAccount> {
  const { password, ...rest } = account;
  if (rest.passwordHash !== undefined || password === undefined) return rest;
  return { ...rest, passwordHash: await hashPassword(password) };
}
