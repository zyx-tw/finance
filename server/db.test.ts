import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDb } from "./db"

test("a ledger made before note steps keeps its journal and takes note steps", () => {
  const dir = mkdtempSync(join(tmpdir(), "db-"))
  const path = join(dir, "finance.db")
  const old = new Database(path, { create: true })
  old.exec(`
    create table batches (id text primary key, source text not null default '', created_at integer not null, reverted_at integer);
    create table batch_undo (
      seq integer primary key autoincrement,
      batch text not null references batches(id),
      kind text not null check (kind in ('account', 'balance', 'statement', 'row', 'claim')),
      key text not null,
      before text,
      after text not null,
      partner integer,
      void integer not null default 0
    );
    insert into batches (id, created_at) values ('b-1', 1);
    insert into batch_undo (batch, kind, key, after) values ('b-1', 'row', '7', '{}');
  `)
  old.close()
  const db = openDb(path)
  expect(db.query("select batch, kind, key from batch_undo").all()).toEqual([{ batch: "b-1", kind: "row", key: "7" }])
  db.query("insert into batch_undo (batch, kind, key, after) values ('b-1', 'note', '7', '{}')").run()
  db.query("insert into batch_undo (batch, kind, key, after) values ('b-1', 'tag', '7', '{}')").run()
  expect(() => db.query("insert into batch_undo (batch, kind, key, after) values ('b-1', 'nope', '7', '{}')").run()).toThrow()
  expect((db.query("select count(*) as n from sqlite_master where type = 'index' and tbl_name = 'batch_undo'").get() as { n: number }).n).toBe(3)
  db.close()
  openDb(path).close()
  rmSync(dir, { recursive: true, force: true })
})
