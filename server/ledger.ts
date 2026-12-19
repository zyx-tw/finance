import { createHash, randomBytes } from "node:crypto"
import { CATEGORIES, INCOME_TAGS, TAGS, categorize, merchantOf, normalize, type Tag } from "./categories"
import type { Placed, Unsorted } from "./ai"
import type { Db } from "./db"
import { HttpError } from "./http"
import { maxMatching } from "./match"

/** Words a bank or card prints on a row that moves money between accounts. */
const TRANSFER_WORDS = /轉帳|轉入|轉出|跨行|匯款|繳款|扣繳|卡費|信用卡|提款|存入|儲值|加值|交割|證券|自動扣款|自扣|TRANSFER|PAYMENT/i

const KINDS = ["deposit", "investment", "card", "loan"] as const
const TX_KINDS = ["expense", "income", "transfer", "fee"] as const
type TxKind = (typeof TX_KINDS)[number]

export type Tx = {
  id: number
  account_id: string
  date: string
  posted_date: string | null
  amount: number
  description: string
  merchant: string
  kind: TxKind
  category: string | null
  category_source: string | null
  note: string | null
  tag: Tag | null
}

/** Journal steps of batches still in place, not undone already. */
const LIVE = "select u.* from batch_undo u join batches b on b.id = u.batch where b.reverted_at is null and u.void = 0"
/** Every column of a transaction, to put a whole row back as it was. */
const TX_COLUMNS = ["id", "account_id", "date", "posted_date", "amount", "description", "merchant", "kind", "category", "category_source", "external_id", "source", "batch", "created_at", "provisional", "note", "tag"] as const
/** A provisional row and a statement row are one transaction when the account and amount agree within this many days. */
const SETTLE_DAYS = 3

/** The journal key of a notice by its account and id: a settled notice may never have had a row id. */
const noticeKey = (account: string, externalId: string) => `notice:${account}|${externalId}`

/** How a row is filed: what a revert puts back. */
type Filed = { kind: string; category: string | null; category_source: string | null }
const filed = (row: Filed): Filed => ({ kind: row.kind, category: row.category, category_source: row.category_source })
/** A row's note: what a revert puts back when an import copied one onto it. */
type Noted = { note: string | null }
/** A row's tag, journaled like its note. */
type Tagged = { tag: string | null }

/** A batch id: what an importer names its import, or what the server names it. */
const BATCH = /^[a-z0-9][a-z0-9.:_-]*$/
const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
const cents = (value: unknown, field: string) => {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 1e11) throw new HttpError(422, `${field} must be a number`)
  return Math.round(value * 100)
}
const text = (value: unknown, field: string, max = 200) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new HttpError(422, `${field} must be text of 1 to ${max} characters`)
  return value.trim()
}
const date = (value: unknown, field: string) => {
  if (typeof value !== "string" || !DATE.test(value)) throw new HttpError(422, `${field} must be YYYY-MM-DD`)
  return value
}
const list = (value: unknown, field: string) => {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20_000) throw new HttpError(422, `${field} must be a list`)
  return value as Record<string, unknown>[]
}
const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 86_400_000
const iso = (days: number) => new Date(days * 86_400_000).toISOString().slice(0, 10)
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
const money = (value: number) => value / 100
/** The first date on or after `from` that falls on this day of the month, or on the month's last day when it is shorter. */
function nextOn(on: number, from: string) {
  const [y, m] = from.split("-").map(Number)
  for (let i = m - 1; ; i++) {
    const found = iso(Date.UTC(y, i, Math.min(on, new Date(Date.UTC(y, i + 1, 0)).getUTCDate())) / 86_400_000)
    if (found >= from) return found
  }
}
const later = (a: string, b: string) => (a > b ? a : b)

/** A masked account number, as a bank prints the other side of a transfer: 0000044257***924. */
const TO_ACCOUNT = /\d{3,}\*{2,}\d{2,}/

/** What a row is when the importer does not say: a card payment moves money, it does not spend it. */
function kindOf(accountKind: string, amount: number, description: string): TxKind {
  const name = normalize(description)
  if (accountKind === "card" && amount > 0 && /繳款|PAYMENT|扣繳/.test(name)) return "transfer"
  if (accountKind !== "card" && /信用卡款|卡費|繳卡|信用卡費/.test(name)) return "transfer"
  if (amount < 0 && /手續費|年費|違約金/.test(name)) return "fee"
  if (accountKind === "card") return "expense"
  return amount > 0 ? "income" : "expense"
}

type NoticeRow = Tx & { id: number; external_id: string; batch: string | null; date: string }

export function createLedger(db: Db, today = () => new Date().toISOString().slice(0, 10)) {
  /**
   * Takes accounts, balances, statements and transactions in one call. Sending
   * the same payload again changes nothing: a transaction is known by its
   * account and external id.
   */
  function importAll(body: Record<string, unknown>) {
    const source = body.source === undefined ? "" : text(body.source, "source")
    const now = Date.now()
    const batch = body.batch === undefined ? `import-${now}-${randomBytes(4).toString("hex")}` : text(body.batch, "batch", 64)
    if (!BATCH.test(batch)) throw new HttpError(422, "batch must be lower case letters, digits, '.', ':', '_' and '-'")
    const result = { batch, accounts: 0, balances: 0, statements: 0, inserted: 0, duplicates: 0, conflicts: 0, transfers: 0, settled: 0, replaced: 0, unmatched: 0 }
    // Every value this batch writes outside its own new rows, to put back on revert.
    const undo = (kind: "account" | "balance" | "statement" | "row" | "claim", key: string, before: unknown, after: unknown, partner: number | null = null) =>
      db
        .query("insert into batch_undo (batch, kind, key, before, after, partner) values (?, ?, ?, ?, ?, ?)")
        .run(batch, kind, key, before == null ? null : JSON.stringify(before), JSON.stringify(after), partner)
    const kinds = new Map<string, string>()
    const accountKind = (id: string) => {
      if (!kinds.has(id)) {
        const row = db.query("select kind from accounts where id = ?").get(id) as { kind: string } | null
        if (!row) throw new HttpError(422, `unknown account ${id}`)
        kinds.set(id, row.kind)
      }
      return kinds.get(id)!
    }

    db.transaction(() => {
      const known = db.query("select reverted_at from batches where id = ?").get(batch) as { reverted_at: number | null } | null
      if (known?.reverted_at) throw new HttpError(409, "this batch was reverted; send a new batch")
      if (!known) db.query("insert into batches (id, source, created_at) values (?, ?, ?)").run(batch, source, now)
      for (const [i, a] of list(body.accounts, "accounts").entries()) {
        const id = text(a.id, `accounts[${i}].id`, 64)
        if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new HttpError(422, `accounts[${i}].id must be lower case letters, digits and hyphens`)
        if (!KINDS.includes(a.kind as (typeof KINDS)[number])) throw new HttpError(422, `accounts[${i}].kind must be one of ${KINDS.join(", ")}`)
        const before = db.query("select name, kind, institution from accounts where id = ?").get(id)
        db.query(
          "insert into accounts (id, name, kind, institution, currency, created_at) values (?, ?, ?, ?, ?, ?) on conflict(id) do update set name = excluded.name, kind = excluded.kind, institution = excluded.institution",
        ).run(id, text(a.name, `accounts[${i}].name`), a.kind as string, a.institution === undefined ? "" : text(a.institution, `accounts[${i}].institution`), "TWD", now)
        undo("account", id, before, db.query("select name, kind, institution from accounts where id = ?").get(id))
        result.accounts++
      }
      for (const [i, b] of list(body.balances, "balances").entries()) {
        const account = text(b.account, `balances[${i}].account`, 64)
        accountKind(account)
        const on = date(b.date, `balances[${i}].date`)
        const amount = cents(b.amount, `balances[${i}].amount`)
        const before = db.query("select amount from balances where account_id = ? and date = ?").get(account, on)
        db.query("insert into balances (account_id, date, amount) values (?, ?, ?) on conflict(account_id, date) do update set amount = excluded.amount").run(account, on, amount)
        undo("balance", JSON.stringify([account, on]), before, { amount })
        result.balances++
      }
      // The latest closing date of each account's statement in this payload.
      const closings = new Map<string, string>()
      // And the earliest: a payload may carry several periods of one account.
      const firstClosings = new Map<string, string>()
      for (const [i, s] of list(body.statements, "statements").entries()) {
        const account = text(s.account, `statements[${i}].account`, 64)
        accountKind(account)
        const period = text(s.period, `statements[${i}].period`, 7)
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new HttpError(422, `statements[${i}].period must be YYYY-MM`)
        const STATEMENT = "select closing_date, due_date, amount_due from statements where account_id = ? and period = ?"
        const before = db.query(STATEMENT).get(account, period)
        db.query(
          "insert into statements (account_id, period, closing_date, due_date, amount_due) values (?, ?, ?, ?, ?) on conflict(account_id, period) do update set closing_date = excluded.closing_date, due_date = excluded.due_date, amount_due = excluded.amount_due",
        ).run(account, period, date(s.closing_date, `statements[${i}].closing_date`), s.due_date == null ? null : date(s.due_date, `statements[${i}].due_date`), cents(s.amount_due, `statements[${i}].amount_due`))
        undo("statement", JSON.stringify([account, period]), before, db.query(STATEMENT).get(account, period))
        const closing = (db.query(STATEMENT).get(account, period) as { closing_date: string }).closing_date
        if (!(closings.get(account)! >= closing)) closings.set(account, closing)
        if (!(firstClosings.get(account)! <= closing)) firstClosings.set(account, closing)
        result.statements++
      }
      // Two equal purchases on one day are two rows: the nth equal row in a payload gets n in its id.
      const seen = new Map<string, number>()
      const insert = db.query(
        // The id is past every id ever handed out: a reverted batch's ids are never given to new rows.
        `insert or ignore into transactions (id, account_id, date, posted_date, amount, description, merchant, kind, category, category_source, external_id, source, batch, created_at, provisional)
         values (max(coalesce((select max(id) from transactions), 0), coalesce((select value from meta where key = 'tx_high_water'), 0)) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const officials: { id: number; account: string; date: string; amount: number }[] = []
      // Notice rows this payload added, by id.
      const fresh = new Set<number>()
      const spans = new Map<string, { from: string; to: string }>()
      for (const [i, t] of list(body.transactions, "transactions").entries()) {
        const account = text(t.account, `transactions[${i}].account`, 64)
        const on = date(t.date, `transactions[${i}].date`)
        const amount = cents(t.amount, `transactions[${i}].amount`)
        if (amount === 0) continue
        const description = text(t.description, `transactions[${i}].description`)
        const key = `${account}|${on}|${amount}|${description}`
        // Only rows without an id of their own count: a row with its own id never shifts another row's.
        const nth = seen.get(key) ?? 0
        if (t.external_id === undefined) seen.set(key, nth + 1)
        const externalId = t.external_id === undefined ? createHash("sha256").update(`${key}|${nth}`).digest("hex").slice(0, 32) : text(t.external_id, `transactions[${i}].external_id`, 128)
        if (t.kind !== undefined && !TX_KINDS.includes(t.kind as TxKind)) throw new HttpError(422, `transactions[${i}].kind must be one of ${TX_KINDS.join(", ")}`)
        const kind = (t.kind as TxKind | undefined) ?? kindOf(accountKind(account), amount, description)
        const category = kind === "transfer" ? null : kind === "fee" ? "Fees" : categorize(description)
        if (t.provisional !== undefined && typeof t.provisional !== "boolean") throw new HttpError(422, `transactions[${i}].provisional must be true or false`)
        const provisional = t.provisional === true
        // A notice's id and a statement row's id never meet, so a statement row is never taken for a notice sent again.
        if (provisional !== externalId.startsWith("notice:")) throw new HttpError(422, `transactions[${i}].external_id must start with "notice:" exactly when the row is provisional`)
        const posted = t.posted_date == null ? null : date(t.posted_date, `transactions[${i}].posted_date`)
        if (provisional) {
          // A notice a statement row already stands for: sent before, or the statement came first.
          const known = db.query("select json_extract(row, '$.batch') as batch, json_extract(row, '$.date') as date, json_extract(row, '$.amount') as amount, json_extract(row, '$.description') as description from settled where account_id = ? and external_id = ?").get(account, externalId) as { batch: string; date: string; amount: number; description: string } | null
          if (known && (known.date !== on || known.amount !== amount || known.description !== description)) {
            // The same id with other values: not the same row sent again. Counted, and nobody's claim.
            result.conflicts++
            continue
          }
          if (known) {
            result.duplicates++
            // This batch sent the notice too: if the batch that sent it first is taken back, the notice stays with this one.
            if (known.batch !== batch) undo("claim", noticeKey(account, externalId), null, { batch })
            continue
          }
        }
        // The statement covers the days of the rows it really carries: a conflict widens nothing.
        const widen = () => {
          if (provisional) return
          const span = spans.get(account)
          spans.set(account, { from: span && span.from < on ? span.from : on, to: span && span.to > on ? span.to : on })
        }
        const changes = insert.run(account, on, posted, amount, description, merchantOf(description), kind, category, category ? "rule" : null, externalId, source, batch, now, provisional ? 1 : 0).changes
        if (changes) {
          const { id } = db.query("select id from transactions where account_id = ? and external_id = ?").get(account, externalId) as { id: number }
          if (provisional) fresh.add(id)
          else officials.push({ id, account, date: on, amount })
        }
        if (changes) {
          result.inserted++
          widen()
        } else {
          const row = db.query("select id, batch, date, amount, description from transactions where account_id = ? and external_id = ?").get(account, externalId) as { id: number; batch: string | null; date: string; amount: number; description: string } | null
          // The same id with other values: not the same row sent again. Counted, and nobody's claim.
          if (row && (row.date !== on || row.amount !== amount || row.description !== description)) {
            result.conflicts++
            continue
          }
          result.duplicates++
          widen()
          // This batch sent the row too: if the batch that made it is taken back, the row stays with this one.
          if (row && row.batch !== batch) undo("claim", String(row.id), null, { batch })
        }
      }
      // Statement rows stand for notice rows of their account and amount, as many pairs as can be made:
      // the notice row goes, and settled keeps it for a revert. Only the accounts and amounts this payload
      // brought in are looked at, so an import of something else changes nothing here.
      const touched = new Map<string, { account: string; amount: number }>()
      for (const o of officials) touched.set(`${o.account}|${o.amount}`, o)
      for (const id of fresh) {
        const n = db.query("select account_id, amount from transactions where id = ?").get(id) as { account_id: string; amount: number }
        touched.set(`${n.account_id}|${n.amount}`, { account: n.account_id, amount: n.amount })
      }
      const ours = new Set(officials.map(o => o.id))
      for (const { account, amount } of touched.values()) {
        const to = spans.get(account)?.to
        const done = settleNotices(account, amount, (o, n) => {
          // A statement row of this payload: only a notice dated within the statement's own rows,
          // since a later purchase waits for the next statement.
          if (ours.has(o.id)) return to !== undefined && n.date <= to
          // A statement row already in the ledger: only a notice that just arrived. One it passed over before stays so.
          return fresh.has(n.id)
        }, fresh, () => batch, (owning, kind, key, before, after) =>
          db.query("insert into batch_undo (batch, kind, key, before, after) values (?, ?, ?, ?, ?)").run(owning, kind, key, JSON.stringify(before), JSON.stringify(after)),
        )
        // A notice that just arrived was settled, not added; one already in the ledger was replaced.
        result.inserted -= done.fresh
        result.settled += done.fresh
        result.replaced += done.replaced
      }
      // Notice rows a statement covers but has no row for: they stay, and are counted for a person to look at.
      // A charge in a statement's last 5 days may be on the next one, so the count runs to 5 days before
      // the closing date, and from where the previous statement's count stopped: the tail it left out is
      // counted now. A statement with no rows counts its days too.
      for (const account of new Set([...spans.keys(), ...closings.keys()])) {
        const span = spans.get(account)
        const closing = closings.get(account)
        const first = firstClosings.get(account)
        const previous = first ? (db.query("select max(closing_date) as d from statements where account_id = ? and closing_date < ?").get(account, first) as { d: string | null }).d : null
        // With no statement before, the earliest period reaches back a month from its closing date.
        // A month-end date does not overflow: March 31 reaches back to February's last day, then a day on.
        const start = first ? (db.query("select date(min(date(?1, '-1 month'), date(?1, 'start of month', '-1 day')), '+1 day') as d").get(first) as { d: string }).d : undefined
        const from = previous ? (db.query("select date(?, '-4 days') as d").get(previous) as { d: string }).d : [span?.from, start].filter(Boolean).sort()[0]
        const to = closing ?? span?.to
        if (!from || !to) continue
        result.unmatched += (db.query("select count(*) as n from transactions where account_id = ? and provisional = 1 and date >= ? and date <= date(?, '-5 days')").get(account, from, to) as { n: number }).n
      }
      const own = (row: { batch: string | null }) => row.batch === batch
      follow((row, after) => {
        if (!own(row)) undo("row", String(row.id), filed(row), after)
      })
      // Both sides of a pair are written down, own rows too: taking back either side undoes the other.
      result.transfers = pairTransfers((row, partner) => undo("row", String(row.id), filed(row), { kind: "transfer", category: null, category_source: null }, partner))
    })()
    return result
  }

  /** The imports, newest first, with how many of their rows are still in the ledger. */
  function batches(limit = 100) {
    return db
      .query("select b.id, b.source, b.created_at, b.reverted_at, (select count(*) from transactions t where t.batch = b.id) as rows from batches b order by b.created_at desc, b.id desc limit ?")
      .all(Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 1000) : 100)
  }

  /**
   * Takes a whole import back. Its rows go. Every value it wrote elsewhere (an
   * account, a balance, a statement, how an older row is filed) returns to the
   * value it would have without this batch: the last write of a batch still in
   * place, or the value before any batch wrote it. A value a later batch wrote
   * again stays. A value changed outside any import since (a category set by
   * hand) stays too, and is counted in `kept`. A row that was paired as a
   * transfer with one of the removed rows is unpaired.
   */
  function revert(batch: string) {
    const found = db.query("select reverted_at from batches where id = ?").get(batch) as { reverted_at: number | null } | null
    if (!found) throw new HttpError(404, "no such batch")
    if (found.reverted_at) throw new HttpError(409, "this batch was already reverted")
    const result = { batch, removed: 0, handed: 0, restored: 0, kept: 0, unpaired: 0, settled: 0 }
    type Step = { seq: number; batch: string; kind: string; key: string; before: string | null; after: string; partner: number | null }
    const READ: Record<string, (key: string) => unknown> = {
      balance: key => db.query("select amount from balances where account_id = ? and date = ?").get(...(JSON.parse(key) as [string, string])),
      statement: key => db.query("select closing_date, due_date, amount_due from statements where account_id = ? and period = ?").get(...(JSON.parse(key) as [string, string])),
      row: key => db.query("select kind, category, category_source from transactions where id = ?").get(Number(key)),
      note: key => db.query("select note from transactions where id = ?").get(Number(key)),
      tag: key => db.query("select tag from transactions where id = ?").get(Number(key)),
      account: key => db.query("select name, kind, institution from accounts where id = ?").get(key),
    }
    // Writes a value back; null means the value did not exist before any batch.
    const write = (kind: string, key: string, value: Record<string, unknown> | null) => {
      if (kind === "balance") {
        const [account, on] = JSON.parse(key) as [string, string]
        if (value) db.query("update balances set amount = ? where account_id = ? and date = ?").run(value.amount as number, account, on)
        else db.query("delete from balances where account_id = ? and date = ?").run(account, on)
      } else if (kind === "statement") {
        const [account, period] = JSON.parse(key) as [string, string]
        if (value) db.query("update statements set closing_date = ?, due_date = ?, amount_due = ? where account_id = ? and period = ?").run(value.closing_date as string, value.due_date as string | null, value.amount_due as number, account, period)
        else db.query("delete from statements where account_id = ? and period = ?").run(account, period)
      } else if (kind === "row") {
        if (value) db.query("update transactions set kind = ?, category = ?, category_source = ? where id = ?").run(value.kind as string, value.category as string | null, value.category_source as string | null, Number(key))
      } else if (kind === "note") {
        if (value) db.query("update transactions set note = ? where id = ?").run(value.note as string | null, Number(key))
      } else if (kind === "tag") {
        if (value) db.query("update transactions set tag = ? where id = ?").run(value.tag as string | null, Number(key))
      } else if (kind === "account") {
        if (value) db.query("update accounts set name = ?, kind = ?, institution = ? where id = ?").run(value.name as string, value.kind as string, value.institution as string, key)
        else {
          // An account the batch made goes only when nothing else uses it.
          const used = db.query("select (select count(*) from transactions where account_id = ?1) + (select count(*) from balances where account_id = ?1) + (select count(*) from statements where account_id = ?1) as n").get(key) as { n: number }
          if (used.n > 0) return false
          db.query("delete from accounts where id = ?").run(key)
        }
      }
      return true
    }
    const same = (now: unknown, then: string) => now != null && JSON.stringify(now) === then
    db.transaction(() => {
      // Ids handed out so far stay used.
      db.query("insert into meta (key, value) values ('tx_high_water', coalesce((select max(id) from transactions), 0)) on conflict(key) do update set value = max(value, excluded.value)").run()
      const live = LIVE
      // A row a batch still in place sent again moves to that batch instead of going.
      for (const { id, account_id, external_id } of db.query("select id, account_id, external_id from transactions where batch = ?").all(batch) as { id: number; account_id: string; external_id: string }[]) {
        // A notice is claimed by its row id, or by its notice key when it was sent again while a statement row stood for it.
        const claim = db.query(`${live} and u.kind = 'claim' and u.key in (?, ?) and u.batch != ? order by u.seq desc limit 1`).get(String(id), noticeKey(account_id, external_id), batch) as { batch: string } | null
        if (claim) {
          db.query("update transactions set batch = ? where id = ?").run(claim.batch, id)
          // The row's pair goes with it: the batch that keeps the row now owns both sides' steps.
          db.query("update batch_undo set batch = ? where batch = ? and kind = 'row' and partner is not null and (key = ? or partner = ?)").run(claim.batch, batch, String(id), id)
          result.handed++
        }
      }
      /** The live pair step of another row still there that names this row as its partner, if any. */
      const pairedElsewhere = (id: number) =>
        (db.query(`${live} and u.kind = 'row' and u.partner = ? order by u.seq desc`).all(id) as Step[]).find(
          s =>
            !gone.has(Number(s.key)) &&
            same(READ.row(s.key), s.after) &&
            // A later import paired the other row with a third row: this step is history, not the pair.
            !db.query(`${live} and u.kind = 'row' and u.seq > ? and ((u.key = ? and u.partner != ?) or (u.partner = ? and u.key != ?))`).get(s.seq, s.key, id, Number(s.key), String(id)),
        )
      const gone = new Set((db.query("select id from transactions where batch = ?").all(batch) as { id: number }[]).map(r => r.id))
      result.removed = db.query("delete from transactions where batch = ?").run(batch).changes
      db.query("update batches set reverted_at = ? where id = ?").run(Date.now(), batch)
      // Notice rows come back when what settled them goes: this batch's statement rows took their place,
      // or a statement row of this batch stood for a notice another batch sent.
      // Notice rows that came back, to settle again with a statement row still in place.
      const returned = new Map<number, { account_id: string; amount: number }>()
      const reinsert = (row: Record<string, unknown>) => {
        if (!db.query("select 1 from batches where id = ? and reverted_at is null").get(row.batch as string)) return
        if (db.query("select 1 from transactions where account_id = ? and external_id = ?").get(row.account_id as string, row.external_id as string)) return
        const columns = TX_COLUMNS.filter(c => c !== "id" || row.id !== undefined)
        const values = columns.map(c => (c === "id" ? row.id : row[c] ?? null)) as (string | number | null)[]
        // A row that never had an id gets a new one, past every id handed out.
        const id = row.id === undefined ? ["(select max(coalesce((select max(id) from transactions), 0), coalesce((select value from meta where key = 'tx_high_water'), 0)) + 1)"] : []
        db.query(`insert into transactions (${[...(id.length ? ["id"] : []), ...columns].join(", ")}) values (${[...id, ...columns.map(() => "?")].join(", ")})`).run(...values)
        result.restored++
        const came = db.query("select id, account_id, amount from transactions where account_id = ? and external_id = ? and provisional = 1").get(row.account_id as string, row.external_id as string) as { id: number; account_id: string; amount: number } | null
        if (came) returned.set(came.id, came)
        // A transfer whose other side went while the row was away stands alone again.
        if (row.id !== undefined && row.kind === "transfer") {
          const pair = db.query("select before, after, partner from batch_undo where kind = 'row' and key = ? and partner is not null order by seq desc limit 1").get(String(row.id)) as { before: string | null; after: string; partner: number } | null
          // Only the pair's own filing comes undone; a transfer someone set by hand stays.
          const automatic = pair !== null && JSON.stringify(filed(row as unknown as Filed)) === pair.after
          if (automatic && pair.before && !db.query("select 1 from transactions where id = ?").get(pair.partner)) {
            const back = JSON.parse(pair.before) as Filed
            db.query("update transactions set kind = ?, category = ?, category_source = ? where id = ?").run(back.kind, back.category, back.category_source, row.id as number)
          }
        }
      }
      // A notice another batch still in place sent too stays with that batch.
      const freed = new Map<string, { account: string; amount: number }>()
      for (const s of db.query("select account_id, external_id, official, batch, row from settled where json_extract(row, '$.batch') = ?").all(batch) as { account_id: string; external_id: string; official: number; batch: string; row: string }[]) {
        const row = JSON.parse(s.row) as Record<string, unknown>
        const keys = [noticeKey(s.account_id, s.external_id), ...(row.id === undefined ? [] : [String(row.id)])]
        const claim = db.query(`${live} and u.kind = 'claim' and u.batch != ? and u.key in (${keys.map(() => "?").join(", ")}) order by u.seq desc limit 1`).get(batch, ...keys) as { batch: string } | null
        if (!claim) {
          // Nobody else sent it: the notice goes with this batch, and its statement row is free for another.
          db.query("delete from settled where account_id = ? and external_id = ?").run(s.account_id, s.external_id)
          freed.set(`${s.account_id}|${row.amount}`, { account: s.account_id, amount: row.amount as number })
          continue
        }
        db.query("update settled set row = ?, batch = case when batch = ? then ? else batch end where account_id = ? and external_id = ?").run(JSON.stringify({ ...row, batch: claim.batch }), batch, claim.batch, s.account_id, s.external_id)
        // Its pair goes with it, as for a row handed over above.
        if (row.id !== undefined) db.query("update batch_undo set batch = ? where batch = ? and kind = 'row' and partner is not null and (key = ? or partner = ?)").run(claim.batch, batch, String(row.id), row.id as number)
        // So do the category, the note and the tag it set on its statement row.
        db.query("update batch_undo set batch = ? where batch = ? and kind in ('row', 'note', 'tag') and partner is null and key = ?").run(claim.batch, batch, String(s.official))
      }
      // A statement row another batch sent too stays, and still stands for its notice: the record passes to that batch.
      // A notice this batch sent itself goes with it, whoever keeps the statement row.
      db.query("update settled set batch = (select t.batch from transactions t where t.id = settled.official) where batch = ?1 and json_extract(row, '$.batch') != ?1 and official in (select id from transactions)").run(batch)
      const placeholders = [...gone].map(() => "?").join(", ")
      const settledHere = db.query(`select row from settled where batch = ?${gone.size ? ` or official in (${placeholders})` : ""}`).all(batch, ...gone) as { row: string }[]
      db.query(`delete from settled where batch = ?${gone.size ? ` or official in (${placeholders})` : ""}`).run(batch, ...gone)
      for (const { row } of settledHere) reinsert(JSON.parse(row))
      // Each value this batch wrote, once, by its last write; accounts last, once nothing of this batch uses them.
      const mine = db.query("select kind, key, max(seq) as seq from batch_undo where batch = ? and kind != 'claim' and void = 0 group by kind, key order by kind = 'account', seq desc").all(batch) as { kind: string; key: string; seq: number }[]
      for (const { kind, key, seq } of mine) {
        if ((kind === "row" || kind === "note" || kind === "tag") && gone.has(Number(key))) continue
        const last = db.query("select * from batch_undo where seq = ?").get(seq) as Step
        // A batch still in place wrote this value later: the value is its, not ours.
        if (db.query(`${live} and u.kind = ? and u.key = ? and u.seq > ?`).get(kind, key, seq)) {
          result.kept++
          continue
        }
        // Changed since, by hand or by the model: the change stays.
        if (!same(READ[kind](key), last.after)) {
          result.kept++
          continue
        }
        // A row this batch paired that a later import paired with another row stays a transfer.
        const other = kind === "row" && last.partner !== null ? pairedElsewhere(Number(key)) : undefined
        if (other) {
          // The batch that paired the other row owns this side now: taking it back unpairs this row too.
          db.query("insert into batch_undo (batch, kind, key, before, after, partner) values (?, 'row', ?, ?, ?, ?)").run(other.batch, key, last.before, last.after, Number(other.key))
          result.kept++
          continue
        }
        const earlier = db.query(`${live} and u.kind = ? and u.key = ? and u.seq < ? order by u.seq desc limit 1`).get(kind, key, seq) as Step | null
        // No batch in place wrote it before: walk back through the reverted writes this one followed
        // directly, and stop where the value changed outside any import (a hand edit, the model).
        let from = last
        for (;;) {
          const prev = db.query("select * from batch_undo where kind = ? and key = ? and seq < ? order by seq desc limit 1").get(kind, key, from.seq) as Step | null
          if (!prev || prev.after !== from.before) break
          from = prev
        }
        const value = earlier ? earlier.after : from.before
        if (write(kind, key, value === null ? null : JSON.parse(value))) result.restored++
        else result.kept++
      }
      // A row another batch paired with a row that is gone now stands alone again.
      for (const id of gone) {
        const steps = db.query(`${live} and u.kind = 'row' and u.partner = ?`).all(id) as Step[]
        for (const step of steps) {
          db.query("update batch_undo set void = 1 where seq = ?").run(step.seq)
          if (gone.has(Number(step.key))) continue
          if (!same(READ.row(step.key), step.after) || !step.before) {
            result.kept++
            continue
          }
          const other = pairedElsewhere(Number(step.key))
          if (other) {
            // As above: the batch that paired the other row owns this side now.
            db.query("insert into batch_undo (batch, kind, key, before, after, partner) values (?, 'row', ?, ?, ?, ?)").run(other.batch, step.key, step.before, JSON.stringify(READ.row(step.key)), Number(other.key))
            result.kept++
            continue
          }
          write("row", step.key, JSON.parse(step.before))
          result.unpaired++
        }
      }
      // A notice row that came back, or one whose statement row a reverted notice held, settles with a
      // statement row in reach that stands for none, where an import would have paired them.
      // A statement row a reverted notice stood on is free again, and an open notice may take it.
      const groups = new Map(freed)
      for (const r of returned.values()) groups.set(`${r.account_id}|${r.amount}`, { account: r.account_id, amount: r.amount })
      for (const { account, amount } of groups.values()) {
        // Only a pair an import would have made: with a statement row that came before the notice, or with one
        // of a later statement whose rows reach the notice's date. A notice a statement passed over stays open.
        const order = (b: string | null) => (b ? ((db.query("select rowid as r from batches where id = ?").get(b) as { r: number } | null)?.r ?? 0) : 0)
        const reach = (b: string) => (db.query("select max(date) as d from transactions where batch = ? and account_id = ? and provisional = 0").get(b, account) as { d: string | null }).d
        // The pair is the batch's that would have made it: whichever of the two came later.
        const owner = (official: number, notice: NoticeRow) => {
          const b = (db.query("select batch from transactions where id = ?").get(official) as { batch: string | null }).batch
          return b && order(b) > order(notice.batch) ? b : notice.batch ?? b!
        }
        const allowed = (o: { id: number }, n: NoticeRow) => {
          const b = (db.query("select batch from transactions where id = ?").get(o.id) as { batch: string | null }).batch
          if (order(b) < order(n.batch)) return true
          const to = b ? reach(b) : null
          return to !== null && n.date <= to
        }
        result.settled += settleNotices(account, amount, allowed, new Set(), owner, (owning, kind, key, before, after) =>
          db.query("insert into batch_undo (batch, kind, key, before, after) values (?, ?, ?, ?, ?)").run(owning, kind, key, JSON.stringify(before), JSON.stringify(after)),
        ).replaced
      }
      // The journal records a pair only when a row first turns into a transfer; later imports re-pair rows
      // that are transfers already without a trace. So the pairs are worked out again from the rows that are
      // left: a row filed as a transfer by pairing that has no other side now goes back to its filing before
      // it was first paired.
      const standing = new Set(transferPairs().flat())
      for (const { id } of db.query("select id from transactions where kind = 'transfer' and category is null and category_source is null").all() as { id: number }[]) {
        if (standing.has(id)) continue
        const first = db.query("select before from batch_undo where kind = 'row' and key = ? and partner is not null and before is not null order by seq limit 1").get(String(id)) as { before: string } | null
        if (!first) continue
        const was = JSON.parse(first.before) as Filed
        if (was.kind === "transfer") continue
        db.query("update transactions set kind = ?, category = ?, category_source = ? where id = ?").run(was.kind, was.category, was.category_source, id)
        result.unpaired++
      }
      // Rows that can pair now, a notice row that came back too, pair as if the reverted batch had never been:
      // each side is written down under its own batch, so taking back either side undoes the pair.
      {
        pairTransfers((row, partner) => {
          const owner = row.batch ?? (db.query("select batch from transactions where id = ?").get(partner) as { batch: string | null } | null)?.batch
          if (owner) db.query("insert into batch_undo (batch, kind, key, before, after, partner) values (?, 'row', ?, ?, ?, ?)").run(owner, String(row.id), JSON.stringify(filed(row)), JSON.stringify({ kind: "transfer", category: null, category_source: null }), partner)
        })
      }
    })()
    return result
  }

  /** A new row of a merchant someone placed by hand takes that choice, so the model is not asked and cannot undo it. */
  function follow(changed?: (row: Filed & { id: number; batch: string | null }, after: Filed) => void) {
    const HAND = "from transactions u where u.merchant = transactions.merchant and u.category_source = 'user'"
    const NEW = "kind in ('expense', 'income') and category is null and category_source is null"
    const step = (set: string, where: string) => {
      const rows = db.query(`select id, kind, category, category_source, batch from transactions where ${NEW} and ${where}`).all() as (Filed & { id: number; batch: string | null })[]
      for (const row of rows) {
        db.query(`update transactions set ${set} where id = ?`).run(row.id)
        changed?.(row, filed(db.query("select kind, category, category_source from transactions where id = ?").get(row.id) as Filed))
      }
    }
    step(`category = (select u.category ${HAND} and u.category is not null order by u.id desc limit 1), category_source = 'merchant'`, `exists (select 1 ${HAND} and u.category is not null)`)
    step("kind = 'transfer', category_source = 'merchant'", `exists (select 1 ${HAND} and u.kind = 'transfer')`)
  }

  /**
   * Money that leaves one account and reaches another within 3 days, same
   * amount, is one transfer, not a cost and an income, when one side says it
   * moves money (TRANSFER_WORDS). Equal sums alone are not enough: a 1,000
   * purchase and a 1,000 refund or bonus must stay what they are. Each row pairs once.
   */
  type Paired = Pick<Tx, "id" | "account_id" | "date" | "amount" | "kind" | "description" | "category" | "category_source"> & { batch: string | null }
  /**
   * Statement rows of one account and amount stand for its notice rows, as many pairs as can be made
   * among those `allowed` and within SETTLE_DAYS, nearest first: the notice row goes, and settled keeps it
   * for a revert. `fresh` notices arrived just now and keep no id; `owner` names the batch whose revert
   * undoes a pair, and `journal` writes down a row it refiles under that batch.
   */
  function settleNotices(
    account: string,
    amount: number,
    allowed: (o: { id: number; date: string }, n: NoticeRow) => boolean,
    fresh: Set<number>,
    owner: (official: number, notice: NoticeRow) => string,
    journal: (batch: string, kind: "row" | "note" | "tag", key: string, before: Filed | Noted | Tagged, after: Filed | Noted | Tagged) => void,
  ) {
    const done = { fresh: 0, replaced: 0 }
    const notices = db.query("select * from transactions where account_id = ? and amount = ? and provisional = 1").all(account, amount) as NoticeRow[]
    if (!notices.length) return done
    // Only statement rows within reach of an open notice: a common amount has many rows over the years.
    const free = db.query(
      `select id, date from transactions t where account_id = ?1 and amount = ?2 and provisional = 0 and id not in (select official from settled)
       and exists (select 1 from transactions n where n.account_id = ?1 and n.amount = ?2 and n.provisional = 1 and abs(julianday(n.date) - julianday(t.date)) <= ${SETTLE_DAYS})`,
    ).all(account, amount) as { id: number; date: string }[]
    const pairs = maxMatching(free, notices, (o, n) => Math.abs(Date.parse(o.date) - Date.parse(n.date)) <= SETTLE_DAYS * 86_400_000 && allowed(o, n))
    for (const [o, p] of pairs) {
      // A choice made by hand on the notice row holds for the statement row.
      // The step goes with the notice's batch: taking the notice back takes its choice back too.
      // A choice made by hand on the statement row itself wins.
      const was = filed(db.query("select kind, category, category_source from transactions where id = ?").get(o.id) as Filed)
      if (p.category_source === "user" && was.category_source !== "user") {
        const now: Filed = { kind: p.kind, category: p.category, category_source: "user" }
        db.query("update transactions set kind = ?, category = ?, category_source = 'user' where id = ?").run(p.kind, p.category, o.id)
        if (JSON.stringify(was) !== JSON.stringify(now)) journal(p.batch ?? owner(o.id, p), "row", String(o.id), was, now)
      }
      // A note written on the notice row stays with the payment, and goes with the notice's batch like its category.
      const noted = db.query("select note from transactions where id = ?").get(o.id) as Noted
      if (p.note && noted.note === null) {
        db.query("update transactions set note = ? where id = ?").run(p.note, o.id)
        journal(p.batch ?? owner(o.id, p), "note", String(o.id), noted, { note: p.note })
      }
      // So does its tag.
      const tagged = db.query("select tag from transactions where id = ?").get(o.id) as Tagged
      if (p.tag && tagged.tag === null) {
        db.query("update transactions set tag = ? where id = ?").run(p.tag, o.id)
        journal(p.batch ?? owner(o.id, p), "tag", String(o.id), tagged, { tag: p.tag })
      }
      // A row paired with the notice row stands alone again, so it can pair with the statement row.
      for (const step of db.query(`${LIVE} and u.kind = 'row' and u.partner = ?`).all(p.id) as { key: string; before: string | null; after: string }[]) {
        if (Number(step.key) === p.id || !step.before) continue
        // The partner may be a notice row a statement took the place of already.
        const current = db.query("select kind, category, category_source from transactions where id = ?").get(Number(step.key)) as Filed | null
        if (!current) continue
        const now = filed(current)
        if (JSON.stringify(now) !== step.after) continue
        const back = JSON.parse(step.before) as Filed
        db.query("update transactions set kind = ?, category = ?, category_source = ? where id = ?").run(back.kind, back.category, back.category_source, Number(step.key))
        journal(owner(o.id, p), "row", step.key, now, back)
      }
      // Its id stays used, so no later row is given it.
      db.query("insert into meta (key, value) values ('tx_high_water', ?) on conflict(key) do update set value = max(value, excluded.value)").run(p.id)
      db.query("delete from transactions where id = ?").run(p.id)
      // A notice that just arrived never stood as a row anyone saw: it keeps no id, and gets a new one if it comes back.
      const kept: Partial<NoticeRow> = { ...p }
      if (fresh.has(p.id)) delete kept.id
      db.query("insert into settled (account_id, external_id, official, batch, row) values (?, ?, ?, ?, ?)").run(account, p.external_id, o.id, owner(o.id, p), JSON.stringify(kept))
      if (fresh.has(p.id)) done.fresh++
      else done.replaced++
    }
    return done
  }

  /** The pairs of the ledger's own accounts as the rows stand: money out matched with money in. */
  function matchTransfers() {
    const rows = db
      .query("select id, account_id, date, amount, kind, description, category, category_source, batch from transactions where category_source is not 'user' and kind in ('expense', 'income', 'transfer') order by date, id")
      .all() as Paired[]
    const ins = rows.filter(r => r.amount > 0)
    const used = new Set<number>()
    const pairs: [Paired, Paired][] = []
    for (const out of rows) {
      if (out.amount >= 0) continue
      const match = ins.find(r => !used.has(r.id) && r.account_id !== out.account_id && r.amount === -out.amount && Math.abs(day(r.date) - day(out.date)) <= 3 && (TRANSFER_WORDS.test(normalize(out.description)) || TRANSFER_WORDS.test(normalize(r.description))))
      if (!match) continue
      used.add(match.id)
      pairs.push([out, match])
    }
    return pairs
  }
  const transferPairs = () => matchTransfers().map(([a, b]) => [a.id, b.id])

  function pairTransfers(changed?: (row: Paired, partner: number) => void) {
    let paired = 0
    for (const [out, match] of matchTransfers()) {
      for (const [row, partner] of [
        [out, match],
        [match, out],
      ] as const) {
        if (row.kind === "transfer") continue
        changed?.(row, partner.id)
        db.query("update transactions set kind = 'transfer', category = null, category_source = null where id = ?").run(row.id)
        paired++
      }
    }
    return paired
  }

  function accounts() {
    return (
      db
        .query(
          `select a.id, a.name, a.kind, a.institution, b.amount as balance, b.date as balance_date
           from accounts a left join balances b on b.account_id = a.id and b.date = (select max(date) from balances where account_id = a.id)
           order by a.kind, a.name`,
        )
        .all() as { id: string; name: string; kind: string; institution: string; balance: number | null; balance_date: string | null }[]
    ).map(a => ({ ...a, balance: a.balance === null ? null : money(a.balance) }))
  }

  /** Money in, money out and what is left, month by month, with the numbers that read them. */
  function summary(month?: string) {
    const rows = db
      .query(
        `select substr(date, 1, 7) as month,
                sum(case when kind = 'income' then amount else 0 end) as income,
                -sum(case when kind in ('expense', 'fee') then amount else 0 end) as spending
         from transactions group by 1 order by 1`,
      )
      .all() as { month: string; income: number; spending: number }[]
    const worth = db.query("select account_id, date, amount from balances order by date").all() as { account_id: string; date: string; amount: number }[]
    const worthAt = (end: string) => {
      const latest = new Map<string, number>()
      for (const b of worth) if (b.date <= end) latest.set(b.account_id, b.amount)
      return latest.size ? [...latest.values()].reduce((sum, value) => sum + value, 0) : null
    }
    const months = rows.map(r => ({ month: r.month, income: money(r.income), spending: money(r.spending), net: money(r.income - r.spending), net_worth: (w => (w === null ? null : money(w)))(worthAt(`${r.month}-31`)) }))
    // A month still running reads as a cheap month, so the default is the last month that reached its 25th.
    const lastDay = (db.query("select max(date) as d from transactions").get() as { d: string | null }).d
    const whole = lastDay && Number(lastDay.slice(8)) < 25 && months.length > 1 ? months.at(-2)!.month : months.at(-1)?.month
    // A period is a month (YYYY-MM) or a whole year (YYYY), which adds up its months.
    const year = month && /^\d{4}$/.test(month) && months.some(m => m.month.startsWith(`${month}-`)) ? month : null
    const current = year ?? (month && months.some(m => m.month === month) ? month : whole)
    const at = year ? -1 : months.findIndex(m => m.month === current)
    const inYear = year ? months.filter(m => m.month.startsWith(`${year}-`)) : []
    const add = (key: "income" | "spending" | "net") => inYear.reduce((sum, m) => sum + m[key], 0)
    const now = year ? { income: add("income"), spending: add("spending"), net: add("net") } : at < 0 ? null : months[at]
    const before = at < 0 ? [] : months.slice(Math.max(0, at - 6), at)
    const usual = before.length ? before.reduce((sum, m) => sum + m.spending, 0) / before.length : null
    const liquid = accounts().filter(a => a.kind === "deposit" && a.balance !== null).reduce((sum, a) => sum + a.balance!, 0)
    const pace = year ? inYear.slice(-3) : [...before.slice(-3), ...(now ? [now] : [])].slice(-3)
    const monthly = pace.length ? pace.reduce((sum, m) => sum + m.spending, 0) / pace.length : 0
    const categories = current
      ? (
          db
            .query(`select coalesce(category, 'Uncategorized') as category, -sum(amount) as amount, count(*) as count from transactions where kind in ('expense', 'fee') and date like ? group by 1 order by 2 desc`)
            .all(`${current}-%`) as { category: string; amount: number; count: number }[]
        ).map(c => ({ ...c, amount: money(c.amount) }))
      : []
    const incomeSources = current
      ? (
          db
            .query(`select coalesce(nullif(merchant, ''), description) as name, sum(amount) as amount from transactions where kind = 'income' and date like ? group by 1 order by 2 desc`)
            .all(`${current}-%`) as { name: string; amount: number }[]
        ).map(s => ({ ...s, amount: money(s.amount) }))
      : []
    // Tagged deposits by tag, income first: what a payer's money was, apart from what came back.
    const tags = current
      ? (
          db
            .query(`select tag, sum(amount) as amount, count(*) as count from transactions where tag is not null and date like ? group by 1 order by 2 desc`)
            .all(`${current}-%`) as { tag: Tag; amount: number; count: number }[]
        )
          .map(t => ({ ...t, amount: money(t.amount), income: INCOME_TAGS.includes(t.tag) }))
          .sort((a, b) => Number(b.income) - Number(a.income))
      : []
    // Spending per account, the same rows as the total: what each card and each bank account paid for.
    const spendingByAccount = current
      ? (
          db
            .query(
              `select t.account_id as account, a.name, a.kind, -sum(t.amount) as amount, count(*) as count
               from transactions t join accounts a on a.id = t.account_id
               where t.kind in ('expense', 'fee') and t.date like ? group by 1 order by 4 desc`,
            )
            .all(`${current}-%`) as { account: string; name: string; kind: string; amount: number; count: number }[]
        ).map(a => ({ ...a, amount: money(a.amount) }))
      : []
    // Income by what it was: an income tag, or other for every untagged deposit, so the kinds add up to the income.
    const incomeKinds = current
      ? (
          db
            .query(
              `select case when tag in (${INCOME_TAGS.map(() => "?").join(", ")}) then tag else 'other' end as kind, sum(amount) as amount, count(*) as count
               from transactions where kind = 'income' and date like ? group by 1 order by 2 desc`,
            )
            .all(...INCOME_TAGS, `${current}-%`) as { kind: string; amount: number; count: number }[]
        ).map(k => ({ ...k, amount: money(k.amount) }))
      : []
    const all = accounts()
    const known = all.filter(a => a.balance !== null)
    return {
      month: current ?? null,
      net_worth: known.length ? known.reduce((sum, a) => sum + a.balance!, 0) : null,
      assets: known.filter(a => a.balance! > 0).reduce((sum, a) => sum + a.balance!, 0),
      liabilities: -known.filter(a => a.balance! < 0).reduce((sum, a) => sum + a.balance!, 0),
      income: now?.income ?? 0,
      spending: now?.spending ?? 0,
      saved: now?.net ?? 0,
      // Below -100% the rate says nothing a person can read.
      savings_rate: now && now.income > 0 && now.net / now.income >= -1 ? now.net / now.income : null,
      usual_spending: usual,
      versus_usual: usual && now ? now.spending / usual - 1 : null,
      runway_months: monthly > 0 && liquid > 0 ? liquid / monthly : null,
      months,
      categories,
      income_sources: incomeSources,
      tags,
      spending_by_account: spendingByAccount,
      income_kinds: incomeKinds,
      accounts: all,
    }
  }

  function transactions(filter: { month?: string; account?: string; category?: string; q?: string; inbox?: boolean; limit?: number }) {
    const where: string[] = []
    const args: (string | number)[] = []
    const add = (clause: string, ...values: string[]) => {
      where.push(clause)
      args.push(...values)
    }
    // A month (YYYY-MM) or a whole year (YYYY).
    if (filter.month) add("date like ?", `${filter.month}-%`)
    if (filter.account) add("account_id = ?", filter.account)
    if (filter.category) add("category = ?", filter.category)
    if (filter.q) add("(merchant like ? or description like ? or note like ?)", `%${normalize(filter.q)}%`, `%${filter.q}%`, `%${filter.q}%`)
    if (filter.inbox) where.push("kind in ('expense', 'income') and category is null")
    const rows = db
      .query(`select id, account_id, date, posted_date, amount, description, merchant, kind, category, category_source, provisional, note, tag from transactions ${where.length ? `where ${where.join(" and ")}` : ""} order by date desc, id desc limit ?`)
      .all(...args, Math.min(Math.max(filter.limit ?? 500, 1), 2000)) as (Tx & { provisional: number })[]
    return rows.map(r => ({ ...r, amount: money(r.amount), provisional: r.provisional === 1 }))
  }

  /** A choice made by hand: it holds for this row, and for the merchant's other rows nobody chose. */
  function setCategory(id: number, patch: { category?: unknown; kind?: unknown; note?: unknown; tag?: unknown }) {
    const row = db.query("select id, merchant, kind, amount from transactions where id = ?").get(id) as { id: number; merchant: string; kind: TxKind; amount: number } | null
    if (!row) throw new HttpError(404)
    // Check every field before writing any, so a 422 leaves the row as it was.
    if (patch.note !== undefined && patch.note !== null && typeof patch.note !== "string") throw new HttpError(422, "note must be a string or null")
    if (patch.kind !== undefined && !TX_KINDS.includes(patch.kind as TxKind)) throw new HttpError(422, `kind must be one of ${TX_KINDS.join(", ")}`)
    if (patch.category !== undefined && !CATEGORIES.includes(patch.category as (typeof CATEGORIES)[number])) throw new HttpError(422, `category must be one of ${CATEGORIES.join(", ")}`)
    if (patch.tag !== undefined && patch.tag !== null && !TAGS.includes(patch.tag as Tag)) throw new HttpError(422, `tag must be one of ${TAGS.join(", ")}, or null`)
    if (patch.tag !== undefined && patch.tag !== null && row.amount <= 0) throw new HttpError(422, "a tag is for money that came in")
    let same = 0
    db.transaction(() => {
      // A note belongs to this row only: the merchant's other rows were other payments.
      if (patch.note !== undefined) {
        const note = typeof patch.note === "string" ? patch.note.trim().slice(0, 500) : ""
        db.query("update transactions set note = ? where id = ?").run(note || null, id)
      }
      // What a hand-set row may change on the merchant's other rows: anything a person did not set.
      const OTHERS = "merchant = ? and id != ? and (category_source is null or category_source != 'user')"
      if (patch.kind !== undefined) {
        db.query("update transactions set kind = ?, category = case when ? = 'transfer' then null else category end, category_source = 'user' where id = ?").run(patch.kind as string, patch.kind as string, id)
        // A merchant can be both a cost and a transfer (a landlord, a friend): only rows nobody and no rule placed, or the model placed, follow.
        if (patch.kind === "transfer")
          same = db.query(`update transactions set kind = 'transfer', category = null, category_source = 'merchant' where merchant = ? and id != ? and kind in ('expense', 'income') and (category_source is null or category_source = 'model')`).run(row.merchant, id).changes
      }
      if (patch.category !== undefined) {
        // A category on a transfer says it was a cost or an income after all.
        const kind = row.kind === "transfer" && patch.kind === undefined ? (row.amount > 0 ? "income" : "expense") : null
        db.query("update transactions set category = ?, kind = coalesce(?, kind), category_source = 'user' where id = ?").run(patch.category as string, kind, id)
        // The merchant's other rows follow, and so do its transfers that the model or this merchant's rule made, each back to a cost or an income by its sign.
        same = db
          .query(
            `update transactions set category = ?, category_source = 'merchant',
               kind = case when kind = 'transfer' then (case when amount > 0 then 'income' else 'expense' end) else kind end
             where ${OTHERS} and kind != 'fee' and (kind != 'transfer' or category_source in ('model', 'merchant'))`,
          )
          .run(patch.category as string, row.merchant, id).changes
      }
      // A tag says what this one deposit was, and with it whether it is income: it holds for this row only,
      // because one payer sends income and paid-back money under the same name.
      if (patch.tag !== undefined) {
        const tag = patch.tag as Tag | null
        if (tag === null) db.query("update transactions set tag = null where id = ?").run(id)
        else if (INCOME_TAGS.includes(tag)) db.query("update transactions set tag = ?, kind = 'income', category = 'Income', category_source = 'user' where id = ?").run(tag, id)
        else db.query("update transactions set tag = ?, kind = 'transfer', category = null, category_source = 'user' where id = ?").run(tag, id)
      }
    })()
    return { ok: true, same_merchant: same }
  }

  const UNSORTED = "kind in ('expense', 'income') and category is null and category_source is null"

  /** Merchants with no category that the model has not been asked about, one sample row each. */
  function unsorted(): Unsorted[] {
    return (
      db
        .query(
          `select t.merchant, min(t.description) as description, case when sum(t.amount) > 0 then 'in' else 'out' end as direction, min(a.kind) as account_kind
           from transactions t join accounts a on a.id = t.account_id
           where t.kind in ('expense', 'income') and t.category is null and t.category_source is null group by t.merchant order by t.merchant`,
        )
        .all() as Unsorted[]
    )
  }

  /**
   * Files the model's answers: a category, or a transfer, for every row of the
   * merchant nobody has placed. A merchant the model answered null for gets
   * Income or Other by the row's sign, so no row stays uncategorized. A
   * merchant with no answer (the call failed) is left to be asked again.
   */
  function sort(placed: Placed[]) {
    let rows = 0
    db.transaction(() => {
      for (const { merchant, category } of placed) {
        if (category === "Transfer") rows += db.query(`update transactions set kind = 'transfer', category_source = 'model' where merchant = ? and ${UNSORTED}`).run(merchant).changes
        else if (category) rows += db.query(`update transactions set category = ?, category_source = 'model' where merchant = ? and ${UNSORTED}`).run(category, merchant).changes
        // The model saw too little to decide: money in is income, money out is a cost with no better name.
        else rows += db.query(`update transactions set category = case when amount > 0 then 'Income' else 'Other' end, category_source = 'model' where merchant = ? and ${UNSORTED}`).run(merchant).changes
      }
    })()
    return rows
  }

  /**
   * Rows filed before today's rules: a bank row sent to an account number is a
   * cost again, and a row the model once left without a category gets Income
   * or Other. Runs at start; it never touches a row set by hand.
   */
  function settle() {
    // Until 2026-11-13 a bank row sent to an account number was filed as a transfer. That account is
    // usually someone else's, so the money was spent: only a row paired with one of the ledger's own
    // accounts is a transfer, and pairTransfers finds those again.
    const sent = (
      db
        .query("select t.id, t.description from transactions t join accounts a on a.id = t.account_id where t.kind = 'transfer' and t.amount < 0 and a.kind != 'card' and (t.category_source is null or t.category_source = 'rule')")
        .all() as { id: number; description: string }[]
    ).filter(row => TO_ACCOUNT.test(normalize(row.description)))
    const open = db
      .query("select id, amount from transactions where kind in ('expense', 'income') and category is null and category_source = 'model'")
      .all() as { id: number; amount: number }[]
    db.transaction(() => {
      for (const row of sent) db.query("update transactions set kind = 'expense', category = 'Other', category_source = 'rule' where id = ?").run(row.id)
      for (const row of open) db.query("update transactions set category = ? where id = ?").run(row.amount > 0 ? "Income" : "Other", row.id)
      if (sent.length) pairTransfers()
    })()
    return sent.length + open.length
  }

  /**
   * Charges that come back: one merchant, about once a month, about the same
   * amount. A delivery app charges many times a month, so it never qualifies.
   */
  function recurring(on = today()) {
    const rows = db.query("select merchant, date, amount, category from transactions where kind = 'expense' and amount < 0 order by merchant, date").all() as Pick<Tx, "merchant" | "date" | "amount" | "category">[]
    const latest = (db.query("select max(date) as d from transactions").get() as { d: string | null }).d
    // One merchant can bill two plans: charges within 3 days of the same day of month are one plan.
    const groups: { merchant: string; anchor: number; charges: typeof rows }[] = []
    for (const row of rows) {
      const on = Number(row.date.slice(8))
      const near = (anchor: number) => Math.min(Math.abs(on - anchor), 31 - Math.abs(on - anchor)) <= 3
      const group = groups.find(g => g.merchant === row.merchant && near(g.anchor))
      if (group) group.charges.push(row)
      else groups.push({ merchant: row.merchant, anchor: on, charges: [row] })
    }
    // A shop someone visits many times a month has no plan, whatever days the visits fall on.
    const busy = new Set<string>()
    const perMerchant = new Map<string, typeof rows>()
    for (const row of rows) perMerchant.set(row.merchant, [...(perMerchant.get(row.merchant) ?? []), row])
    for (const [merchant, all] of perMerchant) if (all.length / new Set(all.map(r => r.date.slice(0, 7))).size > 2.5) busy.add(merchant)
    const found = []
    for (const { merchant, charges } of groups) {
      if (charges.length < 3 || !latest || busy.has(merchant)) continue
      const days = charges.map(c => day(c.date))
      const gaps = days.slice(1).map((d, i) => d - days[i])
      const monthly = gaps.filter(g => g >= 24 && g <= 37).length
      if (monthly < gaps.length * 0.75) continue
      const amounts = charges.map(c => -c.amount)
      const typical = median(amounts)
      // A foreign charge moves with the exchange rate, so allow 15% around the usual amount.
      if (amounts.filter(a => Math.abs(a - typical) <= typical * 0.15).length < amounts.length * 0.75) continue
      const gap = median(gaps)
      const last = days.at(-1)!
      const dayOfMonth = Math.round(median(charges.map(c => Number(c.date.slice(8)))))
      found.push({
        merchant,
        category: charges.at(-1)!.category,
        amount: money(amounts.at(-1)!),
        usual_amount: money(typical),
        day_of_month: dayOfMonth,
        charges: charges.length,
        first_date: charges[0].date,
        last_date: charges.at(-1)!.date,
        // Never a day that has passed: the plan's day of the month, after today and after the last charge.
        next_date: nextOn(dayOfMonth, later(on, iso(last + 15))),
        // No charge for a month and a half past the usual gap means it stopped.
        active: day(latest) - last <= gap + 14,
      })
    }
    found.sort((a, b) => Number(b.active) - Number(a.active) || b.usual_amount - a.usual_amount)
    const active = found.filter(f => f.active)
    return { monthly_total: active.reduce((sum, f) => sum + f.usual_amount, 0), yearly_total: active.reduce((sum, f) => sum + f.usual_amount, 0) * 12, items: found }
  }

  /** Each card's cycle, read from its statements and from when its payments arrive. */
  function cards(on = today()) {
    const all = accounts().filter(a => a.kind === "card")
    return all.map(card => {
      const statements = db.query("select period, closing_date, due_date, amount_due from statements where account_id = ? order by period").all(card.id) as { period: string; closing_date: string; due_date: string | null; amount_due: number }[]
      const payments = db.query("select date, amount from transactions where account_id = ? and kind = 'transfer' and amount > 0 order by date").all(card.id) as { date: string; amount: number }[]
      const closingDay = statements.length ? Math.round(median(statements.map(s => Number(s.closing_date.slice(8))))) : null
      const due = statements.filter(s => s.due_date)
      const dueDay = due.length ? Math.round(median(due.map(s => Number(s.due_date!.slice(8))))) : null
      const dueGap = due.length ? Math.round(median(due.map(s => day(s.due_date!) - day(s.closing_date)))) : null
      const last = statements.at(-1)
      // The next closing date: the usual day, after the last statement and never a day that has passed.
      const closing = last && closingDay !== null ? nextOn(closingDay, later(on, iso(day(last.closing_date) + 1))) : null
      return {
        id: card.id,
        name: card.name,
        institution: card.institution,
        closing_day: closingDay,
        due_day: dueDay,
        payment_day: payments.length ? Math.round(median(payments.map(p => Number(p.date.slice(8))))) : null,
        payments: payments.length,
        last_statement: last ? { period: last.period, closing_date: last.closing_date, due_date: last.due_date, amount_due: money(last.amount_due) } : null,
        next_closing_date: closing,
        // A month with nothing owed prints no due date, so count from the closing date instead.
        next_due_date: closing && dueGap !== null ? iso(day(closing) + dueGap) : null,
        average_statement: statements.length ? money(statements.reduce((sum, s) => sum + s.amount_due, 0) / statements.length) : null,
      }
    })
  }

  return { importAll, batches, revert, accounts, summary, transactions, setCategory, recurring, cards, unsorted, sort, settle }
}

export type Ledger = ReturnType<typeof createLedger>
