// Progress storage: which steps each learner has completed.
// Shape: { [lessonId]: { completedSteps: number[], completedAt?: string } }
import fs from 'node:fs/promises';
import path from 'node:path';

class MemoryStore {
  constructor() {
    this.data = new Map();
  }
  async get(userId) {
    return structuredClone(this.data.get(userId) ?? {});
  }
  async put(userId, progress) {
    this.data.set(userId, structuredClone(progress));
  }
}

class FileStore extends MemoryStore {
  constructor(file) {
    super();
    this.file = file;
    this.loaded = this.#load();
    this.writing = Promise.resolve();
  }
  async #load() {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.data = new Map(Object.entries(raw));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  async get(userId) {
    await this.loaded;
    return super.get(userId);
  }
  async put(userId, progress) {
    await this.loaded;
    await super.put(userId, progress);
    // Serialise writes and replace atomically so a crash never leaves half a file.
    this.writing = this.writing.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(this.data)), { mode: 0o600 });
      await fs.rename(tmp, this.file);
    });
    return this.writing;
  }
}

class DynamoStore {
  constructor(table, region) {
    this.table = table;
    this.ready = (async () => {
      const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
      const { DynamoDBDocumentClient, GetCommand, PutCommand } = await import('@aws-sdk/lib-dynamodb');
      this.client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
      this.Get = GetCommand;
      this.Put = PutCommand;
    })();
  }
  async get(userId) {
    await this.ready;
    const res = await this.client.send(new this.Get({ TableName: this.table, Key: { userId } }));
    return res.Item?.progress ?? {};
  }
  async put(userId, progress) {
    await this.ready;
    await this.client.send(
      new this.Put({ TableName: this.table, Item: { userId, progress, updatedAt: new Date().toISOString() } }),
    );
  }
}

export function createProgressStore(cfg, region) {
  switch (cfg.store) {
    case 'memory':
      return new MemoryStore();
    case 'file':
      return new FileStore(cfg.file);
    case 'dynamodb':
      if (!cfg.table) throw new Error('PROGRESS_TABLE is required for the dynamodb store');
      return new DynamoStore(cfg.table, region);
    default:
      throw new Error(`Unknown PROGRESS_STORE "${cfg.store}"`);
  }
}

export async function markStep(store, userId, lesson, stepIndex) {
  const progress = await store.get(userId);
  const entry = (progress[lesson.id] ??= { completedSteps: [] });
  if (!entry.completedSteps.includes(stepIndex)) entry.completedSteps.push(stepIndex);
  entry.completedSteps.sort((a, b) => a - b);
  if (!entry.completedAt && entry.completedSteps.length >= lesson.steps.length) {
    entry.completedAt = new Date().toISOString();
  }
  await store.put(userId, progress);
  return entry;
}
