import { randomBytes, randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import path from 'node:path';

const now = () => new Date().toISOString();

export class LocalOwnerService {
  constructor(db, dataDir) {
    this.db = db;
    this.legacyBootstrapTokenPath = path.join(dataDir, 'bootstrap-token');
  }

  async ensureOwner() {
    const owners = await this.db.all('SELECT id FROM owners ORDER BY created_at');
    if (owners.length > 1) throw new Error('Password-free local mode supports one owner record.');

    const ownerId = owners[0]?.id || randomUUID();
    const salt = randomBytes(16).toString('hex');
    const hash = randomBytes(64).toString('hex');
    if (owners.length) {
      await this.db.run('UPDATE owners SET password_salt=?,password_hash=? WHERE id=?', [salt, hash, ownerId]);
    } else {
      await this.db.run('INSERT INTO owners(id,password_salt,password_hash,created_at) VALUES(?,?,?,?)', [ownerId, salt, hash, now()]);
    }

    await this.db.batch([
      { sql: 'DELETE FROM auth_sessions' },
      { sql: "DELETE FROM app_meta WHERE key='bootstrap_hash'" }
    ]);
    await unlink(this.legacyBootstrapTokenPath).catch(() => {});
    return ownerId;
  }
}
