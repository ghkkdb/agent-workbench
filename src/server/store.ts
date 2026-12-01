import { DatabaseSync } from 'node:sqlite';
import type { Agent, Approval, Assignments, ChatMessage, Credential, HarnessItem, HarnessProfile, ModelProfile, Project, Run, Task, WorkEvent } from '../shared.ts';

interface Entities {
  credentials: Credential;
  models: ModelProfile;
  projects: Project;
  tasks: Task;
  runs: Run;
  approvals: Approval;
  chatMessages: ChatMessage;
  defaults: { id: string; assignments: Assignments };
  harnessItems: HarnessItem;
  harnessProfiles: HarnessProfile;
  harnessDefaults: { id: string; profileId: string | null };
  toolPaths: { id: Agent; path: string };
}

type Table = keyof Entities;
const tables: Table[] = ['credentials', 'models', 'projects', 'tasks', 'runs', 'approvals', 'defaults',
  'harnessItems', 'harnessProfiles', 'harnessDefaults', 'toolPaths', 'chatMessages'];

export class Store {
  private db: DatabaseSync;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    for (const table of tables) {
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, scope TEXT NOT NULL, payload TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS ${table}_scope ON ${table}(scope);`);
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, taskId TEXT NOT NULL, runId TEXT, type TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS events_task ON events(taskId, id);`);
  }

  get<K extends Table>(table: K, id: string): Entities[K] | undefined {
    const row = this.db.prepare(`SELECT payload FROM ${table} WHERE id = ?`).get(id);
    return row ? JSON.parse(String(row.payload)) as Entities[K] : undefined;
  }

  list<K extends Table>(table: K, scope?: string): Entities[K][] {
    const rows = scope === undefined
      ? this.db.prepare(`SELECT payload FROM ${table} ORDER BY rowid DESC`).all()
      : this.db.prepare(`SELECT payload FROM ${table} WHERE scope = ? ORDER BY rowid DESC`).all(scope);
    return rows.map(row => JSON.parse(String(row.payload)) as Entities[K]);
  }

  put<K extends Table>(table: K, item: Entities[K], scope = ''): Entities[K] {
    this.db.prepare(`INSERT INTO ${table} (id, scope, payload) VALUES (?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET scope = excluded.scope, payload = excluded.payload`)
      .run(item.id, scope, JSON.stringify(item));
    return item;
  }

  transaction<T>(callback: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  event(taskId: string, runId: string | null, type: WorkEvent['type'], text: string): void {
    this.db.prepare('INSERT INTO events (taskId, runId, type, text, at) VALUES (?, ?, ?, ?, ?)')
      .run(taskId, runId, type, text, new Date().toISOString());
  }

  events(after: number, taskId?: string, limit = 200): WorkEvent[] {
    const rows = taskId
      ? this.db.prepare('SELECT * FROM events WHERE taskId = ? AND id > ? ORDER BY id LIMIT ?').all(taskId, after, limit)
      : this.db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ?').all(after, limit);
    return rows as unknown as WorkEvent[];
  }

  eventTail(taskId: string): WorkEvent[] {
    return this.db.prepare('SELECT * FROM events WHERE taskId = ? ORDER BY id DESC LIMIT 200')
      .all(taskId).reverse() as unknown as WorkEvent[];
  }

  latestEvent(): number {
    return Number(this.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events').get()?.id);
  }

  close(): void {
    this.db.close();
  }
}
