const TYPES = new Set(['memory', 'synopsis', 'characters']);

export function memoryNotificationKey({ workspaceId = '', documentId = '', storyId = '' } = {}) {
  return `${workspaceId || ''}:${documentId || ''}:${storyId || ''}`;
}

export class MemoryNotificationScopes {
  constructor(saved = {}) {
    this.scopes = new Map();
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [storyId, scope] of Object.entries(saved).slice(-100)) {
      if (scope && typeof scope === 'object') {
        this.scopes.set(String(storyId), {
          workspaceId: String(scope.workspaceId || ''),
          documentId: String(scope.documentId || '')
        });
      }
    }
  }

  scope(storyId, fallback = {}) {
    const id = String(storyId || '');
    if (!id) return memoryNotificationKey({ ...fallback, storyId: id });
    let frozen = this.scopes.get(id);
    if (!frozen && (fallback.workspaceId || fallback.documentId)) {
      frozen = { workspaceId: String(fallback.workspaceId || ''), documentId: String(fallback.documentId || '') };
      this.scopes.set(id, frozen);
      if (this.scopes.size > 100) this.scopes.delete(this.scopes.keys().next().value);
    }
    return memoryNotificationKey({ ...frozen, storyId: id });
  }

  serialize() {
    return Object.fromEntries([...this.scopes].slice(-100).map(([storyId, scope]) => [storyId, { ...scope }]));
  }
}

export class SingleFlightPolls {
  constructor() { this.inFlight = new Set(); }
  enter(key) {
    const id = String(key);
    if (this.inFlight.has(id)) return false;
    this.inFlight.add(id);
    return true;
  }
  leave(key) { this.inFlight.delete(String(key)); }
  has(key) { return this.inFlight.has(String(key)); }
}

export class StatusNotifications {
  constructor(saved = {}) {
    this.entries = new Map();
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [key, entry] of Object.entries(saved).slice(-100)) {
      if (!entry || !Array.isArray(entry.known) || !Array.isArray(entry.unread)) continue;
      this.entries.set(key, {
        initialized: entry.initialized !== false,
        known: new Set(entry.known.filter((id) => typeof id === 'string')),
        unread: new Set(entry.unread.filter((id) => typeof id === 'string')),
        failure: String(entry.failure || ''),
        running: new Set(Array.isArray(entry.running) ? entry.running.filter((id) => typeof id === 'string') : [])
      });
    }
  }

  entry(scope, type) {
    if (!TYPES.has(type)) throw new Error('Unknown notification type');
    const key = `${scope}/${type}`;
    if (!this.entries.has(key)) this.entries.set(key, { initialized: false, known: new Set(), unread: new Set(), failure: '', running: new Set() });
    return this.entries.get(key);
  }

  observe(scope, type, resultIds, { notify = false } = {}) {
    const entry = this.entry(scope, type);
    for (const id of resultIds.filter(Boolean).map(String)) {
      if (!entry.known.has(id) && (entry.initialized || notify)) entry.unread.add(id);
      entry.known.add(id);
    }
    entry.initialized = true;
    return this.state(scope, type);
  }

  start(scope, type, jobId) {
    const entry = this.entry(scope, type);
    entry.running.add(String(jobId));
    entry.failure = '';
    return this.state(scope, type);
  }

  finish(scope, type, jobId, { error = '', cancelled = false } = {}) {
    const entry = this.entry(scope, type);
    const id = String(jobId);
    const wasRunning = entry.running.delete(id);
    if (entry.known.has(id) && !wasRunning) return this.state(scope, type);
    entry.known.add(id);
    if (error) entry.failure = String(error);
    else if (!cancelled) entry.unread.add(id);
    return this.state(scope, type);
  }

  acknowledge(scope, type) {
    const entry = this.entry(scope, type);
    entry.unread.clear();
    entry.failure = '';
    return this.state(scope, type);
  }

  clearFailure(scope, type) {
    const entry = this.entry(scope, type);
    entry.failure = '';
    return this.state(scope, type);
  }

  state(scope, type) {
    const entry = this.entry(scope, type);
    return { phase: entry.running.size ? 'running' : entry.failure ? 'failed' : entry.unread.size ? 'unread' : 'idle', pending: entry.running.size, unread: entry.unread.size, error: entry.failure };
  }

  runningJobs() {
    const jobs = [];
    for (const [key, entry] of this.entries) {
      const slash = key.lastIndexOf('/');
      if (slash < 0) continue;
      const scope = key.slice(0, slash);
      const type = key.slice(slash + 1);
      if (!TYPES.has(type)) continue;
      for (const jobId of entry.running) jobs.push({ scope, type, jobId });
    }
    return jobs;
  }

  isKnown(scope, type, jobId) {
    return this.entry(scope, type).known.has(String(jobId));
  }

  isRunning(scope, type, jobId) {
    return this.entry(scope, type).running.has(String(jobId));
  }

  serialize() {
    return Object.fromEntries([...this.entries].slice(-100).map(([key, entry]) => [key, {
      initialized: entry.initialized,
      known: [...entry.known].slice(-256),
      unread: [...entry.unread].slice(-256),
      failure: entry.failure,
      running: [...entry.running].slice(-32)
    }]));
  }
}
