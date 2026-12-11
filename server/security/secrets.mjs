import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { chmodSync, existsSync, openSync, closeSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export function loadOrCreateSecretKey(filePath) {
  if (!existsSync(filePath)) {
    const key = randomBytes(32);
    const fd = openSync(filePath, 'wx', 0o600);
    try { writeFileSync(fd, key); } finally { closeSync(fd); }
  }
  chmodSync(filePath, 0o600);
  const key = readFileSync(filePath);
  if (key.length !== 32) throw new Error('Secret key file has invalid length');
  return key;
}

export function encryptSecret(key, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return {
    secret_ref: randomUUID(),
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    auth_tag: cipher.getAuthTag().toString('base64')
  };
}

export function decryptSecret(key, secret) {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(secret.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(secret.auth_tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(secret.ciphertext, 'base64')),
    decipher.final()
  ]).toString('utf8');
}
