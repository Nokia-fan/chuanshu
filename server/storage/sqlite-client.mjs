import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';

export class SqliteClient {
  #worker;
  #pending = new Map();
  #closed = false;
  #readyPromise;
  #resolveReady;
  #rejectReady;

  constructor(path) {
    this.#readyPromise = new Promise((resolve, reject) => { this.#resolveReady = resolve; this.#rejectReady = reject; });
    this.#worker = new Worker(new URL('./db-worker.mjs', import.meta.url), { workerData: { path } });
    this.#worker.on('message', (message) => {
      if (message.ready) { this.#resolveReady(); return; }
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      if (message.ok) pending.resolve(message.value);
      else pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
    });
    this.#worker.on('error', (error) => {
      this.#rejectReady(error);
      for (const pending of this.#pending.values()) pending.reject(error);
      this.#pending.clear();
    });
    this.#worker.on('exit', (code) => {
      if (code === 0 || this.#closed) return;
      const error = new Error(`SQLite worker exited with code ${code}`);
      this.#rejectReady(error);
      for (const pending of this.#pending.values()) pending.reject(error);
      this.#pending.clear();
    });
  }

  async #send(command) {
    if (this.#closed) return Promise.reject(new Error('SQLite client is closed'));
    await this.#readyPromise;
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#worker.postMessage({ id, command });
    });
  }

  get(sql, params = []) { return this.#send({ type: 'query', statement: { sql, params, mode: 'get' } }); }
  all(sql, params = []) { return this.#send({ type: 'query', statement: { sql, params, mode: 'all' } }); }
  run(sql, params = []) { return this.#send({ type: 'query', statement: { sql, params, mode: 'run' } }); }
  batch(statements) { return this.#send({ type: 'batch', statements }); }
  snapshot(statements) { return this.#send({ type: 'snapshot', statements }); }
  atomicBatch({ guard = null, checks = [], statements = [] }) {
    return this.#send({ type: 'atomicBatch', guard, checks, statements });
  }
  checkpoint() { return this.#send({ type: 'checkpoint' }); }
  integrity() { return this.#send({ type: 'integrity' }); }

  async close() {
    if (this.#closed) return;
    await this.#send({ type: 'close' });
    this.#closed = true;
    await this.#worker.terminate();
  }
}
