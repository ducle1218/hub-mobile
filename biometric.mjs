// Face ID / Touch ID unlock. A platform passkey (WebAuthn) with the PRF extension yields a secret that only comes out
// after the biometric check; it wraps the vault passphrase (AES-GCM). The wrapped passphrase is the only thing stored,
// and the password stays as the fallback. Needs iOS 18+ for PRF; otherwise isSupported() reports false.
import { toB64, fromB64 } from './crypto.mjs';

const enc = new TextEncoder(), dec = new TextDecoder();
const rnd = n => crypto.getRandomValues(new Uint8Array(n));
const INFO = enc.encode('personal-hub-biometric-v1');

export async function isSupported() {
  try {
    return Boolean(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
  } catch { return false; }
}

async function wrapKey(prfOutput, usage) {
  const material = await crypto.subtle.importKey('raw', prfOutput, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: INFO }, material, { name: 'AES-GCM', length: 256 }, false, [usage]);
}
async function prfSecret(credentialId, prfSalt) {
  const assertion = await navigator.credentials.get({ publicKey: {
    challenge: rnd(32), rpId: location.hostname, userVerification: 'required', timeout: 60000,
    allowCredentials: credentialId ? [{ type: 'public-key', id: credentialId }] : [],
    extensions: { prf: { eval: { first: prfSalt } } }
  } });
  const out = assertion?.getClientExtensionResults?.().prf?.results?.first;
  if (!out) throw new Error('This phone did not return a Face ID secret (needs iOS 18 or newer).');
  return { secret: out, credentialId: new Uint8Array(assertion.rawId) };
}

/** Creates the passkey, proves it can produce a secret, and returns the record to store. Must run from a tap. */
export async function enroll(passphrase) {
  const prfSalt = rnd(32);
  const credential = await navigator.credentials.create({ publicKey: {
    challenge: rnd(32), rp: { name: 'Personal Hub', id: location.hostname },
    user: { id: rnd(16), name: 'personal-hub', displayName: 'Personal Hub' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
    attestation: 'none', timeout: 60000, extensions: { prf: {} }
  } });
  if (!credential) throw new Error('Face ID setup was cancelled.');
  const credentialId = new Uint8Array(credential.rawId);
  if (credential.getClientExtensionResults?.().prf?.enabled === false) throw new Error('This phone cannot use Face ID for unlock (needs iOS 18 or newer). Use the password.');
  const { secret } = await prfSecret(credentialId, prfSalt);
  const iv = rnd(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await wrapKey(secret, 'encrypt'), enc.encode(passphrase));
  return { v: 1, id: toB64(credentialId), salt: toB64(prfSalt), iv: toB64(iv), ct: toB64(ct) };
}

/** Prompts Face ID and returns the stored passphrase. Must run from a tap. */
export async function unlockWith(record) {
  const { secret } = await prfSecret(fromB64(record.id, 'id'), fromB64(record.salt, 'salt'));
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(record.iv, 'iv') }, await wrapKey(secret, 'decrypt'), fromB64(record.ct, 'ct'));
    return dec.decode(plain);
  } catch { throw new Error('Face ID data on this phone is no longer valid. Use the password.'); }
}
