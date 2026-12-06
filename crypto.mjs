// Browser/iOS Web Crypto twin of hub/core/vault-crypto.mjs. Byte-compatible envelopes.
// AES-256-GCM, key = PBKDF2-SHA256(passphrase NFKC, salt, 250000). Ciphertext layout is ciphertext||tag.
export const VAULT_VERSION = 1;
export const VAULT_ALG = 'AES-256-GCM';
export const VAULT_KDF = 'PBKDF2-SHA256';
export const VAULT_ITERATIONS = 250000;
const SALT_BYTES = 16, IV_BYTES = 12, TAG_BYTES = 16, MAX_ITERATIONS = 5000000;

export class VaultError extends Error {
  constructor(code, message) { super(message); this.name = 'VaultError'; this.code = code; }
}

export function toB64(bytes) {
  let s = ''; const u = new Uint8Array(bytes);
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromB64(value, field, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw new VaultError('bad-envelope', `Vault ${field} is not valid base64`);
  const s = atob(value), out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  if (length !== undefined && out.length !== length) throw new VaultError('bad-envelope', `Vault ${field} has the wrong length`);
  return out;
}
async function deriveKey(passphrase, salt, iterations, usage) {
  if (typeof passphrase !== 'string' || !passphrase) throw new VaultError('no-passphrase', 'A vault passphrase is required');
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

export async function encryptVault(payload, passphrase, { deviceId = 'unknown', updatedAt = new Date().toISOString(), iterations = VAULT_ITERATIONS, salt, iv } = {}) {
  salt ??= crypto.getRandomValues(new Uint8Array(SALT_BYTES)); iv ??= crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(passphrase, salt, iterations, 'encrypt');
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, new TextEncoder().encode(JSON.stringify(payload)));
  return { version: VAULT_VERSION, alg: VAULT_ALG, kdf: VAULT_KDF, iter: iterations, salt: toB64(salt), iv: toB64(iv), ciphertext: toB64(data), updatedAt, deviceId };
}

export function validateEnvelope(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw new VaultError('bad-envelope', 'Vault file is not a JSON object');
  if (e.version !== VAULT_VERSION || e.alg !== VAULT_ALG || e.kdf !== VAULT_KDF) throw new VaultError('unsupported', 'Unsupported vault format');
  if (!Number.isInteger(e.iter) || e.iter < 1 || e.iter > MAX_ITERATIONS) throw new VaultError('bad-envelope', 'Vault iteration count is out of range');
  const salt = fromB64(e.salt, 'salt', SALT_BYTES), iv = fromB64(e.iv, 'iv', IV_BYTES), data = fromB64(e.ciphertext, 'ciphertext');
  if (data.length < TAG_BYTES) throw new VaultError('bad-envelope', 'Vault ciphertext is truncated');
  return { salt, iv, data };
}

export async function decryptVault(envelope, passphrase) {
  const { salt, iv, data } = validateEnvelope(envelope);
  const key = await deriveKey(passphrase, salt, envelope.iter, 'decrypt');
  let plain;
  try { plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, data); }
  catch { throw new VaultError('wrong-passphrase', 'Wrong vault passphrase, or the vault file was modified'); }
  try { return JSON.parse(new TextDecoder().decode(plain)); }
  catch { throw new VaultError('bad-envelope', 'Vault contents are not valid JSON'); }
}
