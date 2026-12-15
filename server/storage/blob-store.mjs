import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

// Windows rejects FlushFileBuffers on directory handles. File data was synced before rename.
async function syncParent(destination) {
  if (process.platform === 'win32') return;
  const dir = await open(path.dirname(destination), 'r');
  try { await dir.sync(); } finally { await dir.close(); }
}

// A concurrent importer may have published the same content since stat().
// On Windows rename can then fail while the winning file is still open.
// Only accept it after verifying the complete content-addressed payload.
async function publishBlob(temporary, destination, hash, size) {
  try {
    await rename(temporary, destination);
  } catch (error) {
    try {
      if (!['EPERM','EEXIST','EBUSY','EACCES'].includes(error.code)) throw error;
      const stored = await stat(destination).catch(() => null);
      if (!stored?.isFile() || stored.size !== size) throw error;
      const digest = createHash('sha256');
      for await (const chunk of createReadStream(destination)) digest.update(chunk);
      if (digest.digest('hex') !== hash) throw error;
      return;
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
  await syncParent(destination);
}

export class BlobStore {
  constructor(root, tempRoot) {
    this.root = root;
    this.tempRoot = tempRoot;
  }

  pathFor(hash) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid blob hash');
    return path.join(this.root, hash.slice(0, 2), hash);
  }

  async put(bytes) {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const hash = createHash('sha256').update(buffer).digest('hex');
    const destination = this.pathFor(hash);
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    try { await stat(destination); return { hash, size: buffer.length, path: destination }; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await mkdir(this.tempRoot, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.tempRoot, `${randomUUID()}.blob`);
    const file = await open(temporary, 'wx', 0o600);
    try {
      try { await file.writeFile(buffer); await file.sync(); }
      finally { await file.close(); }
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    await publishBlob(temporary, destination, hash, buffer.length);
    return { hash, size: buffer.length, path: destination };
  }

  async putFile(filePath) {
    await mkdir(this.tempRoot, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.tempRoot, `${randomUUID()}.blob`);
    const file = await open(temporary, 'wx', 0o600);
    const digest = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of createReadStream(filePath)) {
        digest.update(chunk);
        size += chunk.length;
        await file.write(chunk);
      }
      await file.sync();
    } catch (error) {
      await file.close();
      await unlink(temporary).catch(() => {});
      throw error;
    }
    await file.close();
    const hash = digest.digest('hex');
    const destination = this.pathFor(hash);
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const existing = await stat(destination).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing) await unlink(temporary);
    else await publishBlob(temporary, destination, hash, size);
    return { hash, size, path: destination };
  }

  async get(hash) {
    return readFile(this.pathFor(hash));
  }

  async removeTemporary(file) {
    try { await unlink(file); } catch {}
  }
}
