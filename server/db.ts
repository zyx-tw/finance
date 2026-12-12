import { Database } from "bun:sqlite"

// Money is an integer in the currency's minor unit (cents), so sums stay exact.
// In an account's own ledger a negative amount leaves the account and a
// positive one enters it; a card purchase is negative, a card payment positive.
// A balance is what the account is worth to its owner: a card's debt is negative.
export function openDb(path: string) {
  const db = new Database(path, { create: true, strict: true })
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA foreign_keys = ON")
  db.exec(`
    create table if not exists sessions (
      token_hash text primary key,
      sid text not null,
      created_at integer not null,
      expires_at integer not null
    );
    create table if not exists spent_tokens (jti text primary key, expires_at integer not null);

    create table if not exists accounts (
      id text primary key,
      name text not null,
      kind text not null check (kind in ('deposit', 'investment', 'card', 'loan')),
      institution text not null default '',
      currency text not null default 'TWD',
      created_at integer not null
    );
    create table if not exists balances (
      account_id text not null references accounts(id),
      date text not null,
      amount integer not null,
      primary key (account_id, date)
    );
    create table if not exists statements (
      account_id text not null references accounts(id),
      period text not null,
      closing_date text not null,
      due_date text,
      amount_due integer not null,
      primary key (account_id, period)
    );
    create table if not exists transactions (
      id integer primary key,
      account_id text not null references accounts(id),
      date text not null,
      posted_date text,
      amount integer not null,
      description text not null,
      merchant text not null,
      kind text not null check (kind in ('expense', 'income', 'transfer', 'fee')),
      category text,
      -- 'rule' came from the built-in rules, 'model' from Claude, 'merchant' from a hand-set row of the same merchant;
      -- 'user' was set by hand and never changes again.
      category_source text,
      external_id text not null,
      source text not null default '',
      created_at integer not null,
      unique (account_id, external_id)
    );
    create index if not exists transactions_date on transactions(date);
    create index if not exists transactions_merchant on transactions(merchant);

    -- Every import is one batch, so a whole import can be taken back. batch_undo is the history of
    -- every value an import wrote outside its own new rows: the value before (null when it made it)
    -- and after. A row it paired as a transfer names its partner, so the pair comes apart when
    -- either side is taken back; void marks a step already undone that way.
    create table if not exists batches (
      id text primary key,
      source text not null default '',
      created_at integer not null,
      reverted_at integer
    );
    create table if not exists batch_undo (
      seq integer primary key autoincrement,
      batch text not null references batches(id),
      kind text not null check (kind in ('account', 'balance', 'statement', 'row', 'claim', 'note', 'tag')),
      key text not null,
      before text,
      after text not null,
      partner integer,
      void integer not null default 0
    );
    create index if not exists batch_undo_batch on batch_undo(batch);
    create index if not exists batch_undo_key on batch_undo(kind, key);
    create index if not exists batch_undo_partner on batch_undo(partner);
    -- tx_high_water: the highest transaction id ever handed out, so a revert never frees an id for reuse.
    create table if not exists meta (key text primary key, value integer not null);

    -- A bank's notice of a transaction is filed at once as a provisional row; the statement's own row
    -- stands for it later. settled is which statement row stands for which notice row: the notice row
    -- as it was (row, JSON), and the batch that settled them, so a revert can bring the notice back.
    create table if not exists settled (
      account_id text not null,
      external_id text not null,
      official integer not null,
      batch text not null references batches(id),
      row text not null,
      primary key (account_id, external_id)
    );
    -- One statement row stands for one notice.
    create unique index if not exists settled_official on settled(official);
    create index if not exists settled_batch on settled(batch);
  `)
  // Until 2026-11 a model's answer waited in a `suggestion` column for a person to accept it.
  // The model now files its answers itself: apply the ones still waiting, then drop the column.
  // A row someone set by hand (category_source = 'user') keeps what they chose.
  const columns = db.query("select name from pragma_table_info('transactions')").all() as { name: string }[]
  if (columns.some(c => c.name === "suggestion")) {
    // One transaction: either the answers are applied and the column is gone, or nothing changed.
    db.transaction(() => {
      db.run("update transactions set kind = 'transfer', category_source = 'model' where suggestion = 'Transfer' and kind in ('expense', 'income') and category is null and category_source is null")
      db.run("update transactions set category = suggestion, category_source = 'model' where suggestion is not null and kind in ('expense', 'income') and category is null and category_source is null")
      db.run("alter table transactions drop column suggestion")
    })()
  }
  if (!columns.some(c => c.name === "batch")) {
    db.run("alter table transactions add column batch text")
    db.run("create index if not exists transactions_batch on transactions(batch)")
  }
  if (!columns.some(c => c.name === "provisional")) db.run("alter table transactions add column provisional integer not null default 0")
  // What a row really was, written by hand: the bank's description often names only the payer.
  if (!columns.some(c => c.name === "note")) db.run("alter table transactions add column note text")
  // A note an import copies onto a row is journaled too (kind 'note', 2026-12): widen the kind check.
  // SQLite cannot change a check in place, so the table is copied into one with the new check, in one transaction.
  // A deposit's tag (2026-12) is journaled the same way: kind 'tag'.
  if (!columns.some(c => c.name === "tag")) db.run("alter table transactions add column tag text")
  const undo = db.query("select sql from sqlite_master where type = 'table' and name = 'batch_undo'").get() as { sql: string }
  if (!undo.sql.includes("'tag'")) {
    const body = undo.sql.slice(undo.sql.indexOf("(") + 1, undo.sql.lastIndexOf(")")).replace(/'row', 'claim'(, 'note')?\)/, "'row', 'claim', 'note', 'tag')")
    db.transaction(() => {
      db.run(`create table batch_undo_new (${body})`)
      db.run("insert into batch_undo_new select * from batch_undo")
      db.run("drop table batch_undo")
      db.run("alter table batch_undo_new rename to batch_undo")
      db.run("create index if not exists batch_undo_batch on batch_undo(batch)")
      db.run("create index if not exists batch_undo_key on batch_undo(kind, key)")
      db.run("create index if not exists batch_undo_partner on batch_undo(partner)")
    })()
  }
  return db
}

export type Db = ReturnType<typeof openDb>

/** Marks an auth token id spent; false if it already was. A token works once, even across a restart. */
export function spendToken(db: Db, jti: string, expiresAt: number) {
  db.query("delete from spent_tokens where expires_at < ?").run(Date.now())
  return db.query("insert or ignore into spent_tokens (jti, expires_at) values (?, ?)").run(jti, expiresAt).changes === 1
}
