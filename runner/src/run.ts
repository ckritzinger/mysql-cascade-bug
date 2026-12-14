/**
 * Repro: InnoDB FK cascades (MySQL < 9.6) never reach the binlog, so PowerSync never sees them.
 *
 * Flow: seed MySQL -> client syncs -> mutate parents in MySQL -> wait for sentinel -> diff MySQL vs client SQLite.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { column, PowerSyncDatabase, Schema, Table, type PowerSyncBackendConnector } from '@powersync/node';
import { SignJWT, base64url } from 'jose';
import mysql from 'mysql2/promise';

const MYSQL_VERSION = process.env.MYSQL_VERSION ?? 'unknown';
const SYNC_URL = process.env.SYNC_URL ?? 'http://localhost:18080';
const HS256_SECRET = 'FAtfnc3rm_jC12AgRIRjoQSYHMufRmkNNNOIZ4YWdnA'; // matches powersync/powersync.yaml
const USER_ID = 'user1';
const OUT_DIR = resolve(import.meta.dirname, '../../out');
const TIMEOUT_MS = 120_000;

// ---------- client schema ----------
const todo = (fk: string) => new Table({ [fk]: column.text, description: column.text });
const schema = new Schema({
  marker: new Table({}),
  s1_lists: new Table({ name: column.text }),
  s1_todos: todo('list_id'),
  s2_lists: new Table({ owner_id: column.text, name: column.text }),
  s2_todos: todo('list_id'),
  s3_lists: new Table({ name: column.text }),
  s3_todos: todo('list_id'),
  s4_lists: new Table({ code: column.text, name: column.text }),
  s4_todos: todo('list_code')
});

class Connector implements PowerSyncBackendConnector {
  async fetchCredentials() {
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', kid: 'dev' })
      .setSubject(USER_ID)
      .setAudience('powersync')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(base64url.decode(HS256_SECRET));
    return { endpoint: SYNC_URL, token };
  }
  async uploadData() {
    // Read-only client: all writes go straight to MySQL.
  }
}

// ---------- scenarios ----------
type Row = Record<string, unknown> & { id: string };
type Scenario = { key: string; label: string; truthSql: string; clientSql: string };

const SCENARIOS: Record<string, Scenario> = {
  control: {
    key: 'control',
    label: 'CONTROL: direct child DELETE (no FK action)',
    truthSql: `SELECT id, list_id, description FROM s1_todos WHERE id = 's1-ctrl'`,
    clientSql: `SELECT id, list_id, description FROM s1_todos WHERE id = 's1-ctrl'`
  },
  s1: {
    key: 's1',
    label: 'S1: ON DELETE CASCADE, global stream',
    truthSql: `SELECT id, list_id, description FROM s1_todos WHERE id <> 's1-ctrl'`,
    clientSql: `SELECT id, list_id, description FROM s1_todos WHERE id <> 's1-ctrl'`
  },
  s2: {
    key: 's2',
    label: 'S2: ON DELETE CASCADE, stream via parent subquery',
    truthSql: `SELECT t.id, t.list_id, t.description FROM s2_todos t JOIN s2_lists l ON l.id = t.list_id WHERE l.owner_id = '${USER_ID}'`,
    clientSql: `SELECT id, list_id, description FROM s2_todos`
  },
  s2b: {
    key: 's2b',
    label: 'S2b: ...then re-INSERT parent with same id',
    truthSql: `SELECT t.id, t.list_id, t.description FROM s2_todos t JOIN s2_lists l ON l.id = t.list_id WHERE l.owner_id = '${USER_ID}'`,
    clientSql: `SELECT id, list_id, description FROM s2_todos`
  },
  s3: {
    key: 's3',
    label: 'S3: ON DELETE SET NULL, global stream',
    truthSql: `SELECT id, list_id, description FROM s3_todos`,
    clientSql: `SELECT id, list_id, description FROM s3_todos`
  },
  s4: {
    key: 's4',
    label: 'S4: ON UPDATE CASCADE (unique key), global stream',
    truthSql: `SELECT id, list_code, description FROM s4_todos`,
    clientSql: `SELECT id, list_code, description FROM s4_todos`
  }
};

type Result = { scenario: string; label: string; verdict: string; mysql: Row[]; client: Row[]; diff: string[] };

function diffRows(truth: Row[], client: Row[]): string[] {
  const norm = (v: unknown) => (v === undefined ? null : v);
  const t = new Map(truth.map((r) => [r.id, r]));
  const c = new Map(client.map((r) => [r.id, r]));
  const out: string[] = [];
  for (const [id, row] of c) {
    const tr = t.get(id);
    if (!tr) {
      out.push(`client has ${id} (${JSON.stringify(row)}) — gone in MySQL`);
      continue;
    }
    for (const k of Object.keys(tr)) {
      if (norm(tr[k]) !== norm(row[k])) {
        out.push(`${id}.${k}: MySQL=${JSON.stringify(tr[k])} client=${JSON.stringify(row[k])}`);
      }
    }
  }
  for (const id of t.keys()) if (!c.has(id)) out.push(`client missing ${id}`);
  return out;
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const dbFile = `client-${MYSQL_VERSION}.db`;
  for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(resolve(OUT_DIR, dbFile + suffix), { force: true });

  const my = await mysql.createConnection({ host: '127.0.0.1', port: 33306, user: 'root', password: 'root', database: 'app' });
  const [[{ v }]] = (await my.query('SELECT VERSION() AS v')) as any;
  console.log(`MySQL server version: ${v}`);

  // ---- seed ----
  await my.query(`INSERT INTO s1_lists VALUES ('s1-L1','cascade me'), ('s1-L2','keep me')`);
  await my.query(
    `INSERT INTO s1_todos VALUES ('s1-t1','s1-L1','a'), ('s1-t2','s1-L1','b'), ('s1-keep','s1-L2','c'), ('s1-ctrl','s1-L2','direct delete')`
  );
  await my.query(`INSERT INTO s2_lists VALUES ('s2-L1','${USER_ID}','cascade me')`);
  await my.query(`INSERT INTO s2_todos VALUES ('s2-t1','s2-L1','a'), ('s2-t2','s2-L1','b')`);
  await my.query(`INSERT INTO s3_lists VALUES ('s3-L1','set null me')`);
  await my.query(`INSERT INTO s3_todos VALUES ('s3-t1','s3-L1','a'), ('s3-t2','s3-L1','b')`);
  await my.query(`INSERT INTO s4_lists VALUES ('s4-L1','OLD','rename my code')`);
  await my.query(`INSERT INTO s4_todos VALUES ('s4-t1','OLD','a'), ('s4-t2','OLD','b')`);

  // ---- client ----
  const db = new PowerSyncDatabase({ schema, database: { dbFilename: dbFile, dbLocation: OUT_DIR } });
  await db.connect(new Connector());

  const waitForCaughtUp = async (phase: string) => {
    const id = randomUUID();
    await my.query('INSERT INTO marker (id) VALUES (?)', [id]);
    const start = Date.now();
    while (Date.now() - start < TIMEOUT_MS) {
      const r = await db.getOptional('SELECT id FROM marker WHERE id = ?', [id]);
      if (r) {
        console.log(`  [${phase}] client caught up in ${Date.now() - start}ms`);
        return;
      }
      await new Promise((res) => setTimeout(res, 200));
    }
    throw new Error(`[${phase}] timed out waiting for sentinel ${id}. sync status: ${JSON.stringify(db.currentStatus)}`);
  };

  const check = async (key: string): Promise<Result> => {
    const s = SCENARIOS[key];
    const [truth] = (await my.query(s.truthSql)) as [Row[], unknown];
    const client = (await db.getAll(s.clientSql)) as Row[];
    const diff = diffRows(truth, client);
    return { scenario: key, label: s.label, verdict: diff.length ? 'BUG' : 'OK', mysql: truth, client, diff };
  };

  console.log('Phase 1: initial sync');
  await waitForCaughtUp('initial');
  const baseline = await Promise.all(Object.keys(SCENARIOS).filter((k) => k !== 's2b').map(check));
  const badBaseline = baseline.filter((r) => r.verdict !== 'OK');
  if (badBaseline.length) {
    throw new Error(`Baseline mismatch before any FK action — repro is broken:\n${JSON.stringify(badBaseline, null, 2)}`);
  }
  console.log('  baseline: client matches MySQL for all scenarios');

  console.log('Phase 2: parent mutations');
  await my.query(`DELETE FROM s1_todos WHERE id = 's1-ctrl'`); // control: plain row delete
  await my.query(`DELETE FROM s1_lists WHERE id = 's1-L1'`); // cascades to s1-t1, s1-t2
  await my.query(`DELETE FROM s2_lists WHERE id = 's2-L1'`); // cascades to s2-t1, s2-t2
  await my.query(`DELETE FROM s3_lists WHERE id = 's3-L1'`); // sets s3-t*.list_id = NULL
  await my.query(`UPDATE s4_lists SET code = 'NEW' WHERE id = 's4-L1'`); // cascades s4-t*.list_code = NEW
  await waitForCaughtUp('mutations');
  const results: Result[] = [];
  for (const k of ['control', 's1', 's2', 's3', 's4']) results.push(await check(k));

  console.log('Phase 3: re-insert S2 parent with the same id');
  await my.query(`INSERT INTO s2_lists VALUES ('s2-L1','${USER_ID}','new list, same id')`);
  await waitForCaughtUp('s2-reinsert');
  results.push(await check('s2b'));

  // S2 looks fine on its own; if S2b resurrects ghosts, S2 was only masked.
  const s2 = results.find((r) => r.scenario === 's2')!;
  const s2b = results.find((r) => r.scenario === 's2b')!;
  if (s2.verdict === 'OK' && s2b.verdict === 'BUG') s2.verdict = 'OK (masked)';

  // Control must pass, otherwise the pipeline itself is broken and nothing else means anything.
  const control = results.find((r) => r.scenario === 'control')!;
  if (control.verdict !== 'OK') console.log('!! CONTROL FAILED — replication itself is broken; ignore other verdicts');

  // ---- report ----
  const lines = [
    `## MySQL ${v}`,
    '',
    '| Scenario | Verdict | Detail |',
    '|---|---|---|',
    ...results.map((r) => `| ${r.label} | **${r.verdict}** | ${r.diff.join('<br>') || '—'} |`),
    ''
  ];
  const md = lines.join('\n');
  console.log('\n' + md);
  writeFileSync(resolve(OUT_DIR, `results-${MYSQL_VERSION}.md`), md);
  writeFileSync(resolve(OUT_DIR, `results-${MYSQL_VERSION}.json`), JSON.stringify({ mysql: v, results }, null, 2));

  await db.disconnectAndClear().catch(() => {});
  await db.close();
  await my.end();
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  }
);
