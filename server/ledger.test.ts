import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createApp } from "./app"
import { loadConfig } from "./config"
import type { Gate } from "./gate"

const ORIGIN = "http://finance.test"
const TOKEN = "t".repeat(40)
let dir: string
let app: ReturnType<typeof createApp>

const req = (path: string, init: RequestInit & { token?: string | null } = {}) => {
  const headers = new Headers(init.headers)
  headers.set("host", new URL(ORIGIN).host)
  if (init.token !== null) headers.set("authorization", `Bearer ${init.token ?? TOKEN}`)
  return app.fetch(new Request(ORIGIN + path, { ...init, headers }), "1.1.1.1")
}
const send = (payload: unknown) => req("/api/v1/import", { method: "POST", body: JSON.stringify(payload) })
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const body = async (res: Response | Promise<Response>): Promise<any> => (await res).json()
const mcp = (method: string, params?: unknown) => body(req("/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }))

const months = ["03", "04", "05", "06", "07"]
const PAYLOAD = {
  source: "test",
  accounts: [
    { id: "card", name: "Card", kind: "card" },
    { id: "bank", name: "Bank", kind: "deposit" },
  ],
  balances: [
    { account: "bank", date: "2026-07-31", amount: 50000 },
    { account: "card", date: "2026-07-18", amount: -3000 },
  ],
  statements: [
    { account: "card", period: "2026-06", closing_date: "2026-06-18", due_date: "2026-07-03", amount_due: 4000 },
    { account: "card", period: "2026-07", closing_date: "2026-07-18", due_date: null, amount_due: 3000 },
  ],
  transactions: [
    // One merchant, two plans: day 9 in a foreign currency, day 16 at a fixed price.
    ...months.map((m, i) => ({ account: "card", date: `2026-${m}-09`, amount: -(660 + i * 4), description: "OPENAI *CHATGPT SUBSCR" })),
    ...months.map(m => ({ account: "card", date: `2026-${m}-16`, amount: -690, description: "OPENAI *CHATGPT SUBSCR" })),
    // A delivery app: many charges a month, never a subscription.
    ...months.flatMap(m => ["03", "11", "19", "27"].map(d => ({ account: "card", date: `2026-${m}-${d}`, amount: -200, description: `優步－店${d}` }))),
    // Two equal purchases on one day are two rows.
    { account: "card", date: "2026-07-01", amount: -125, description: "連支＊咖啡店Taipei" },
    { account: "card", date: "2026-07-01", amount: -125, description: "連支＊咖啡店Taipei" },
    // A phone bill paid by card is a cost; a payment to the card is a transfer.
    { account: "card", date: "2026-07-02", amount: -1206, description: "台哥大帳單－網路／語音繳款" },
    { account: "card", date: "2026-07-05", amount: 4000, description: "ＣＵＢＥＡｐｐ轉帳繳款" },
    { account: "bank", date: "2026-07-04", amount: -4000, description: "行銀跨轉" },
    { account: "bank", date: "2026-07-10", amount: -9000, description: "行銀跨轉" },
    { account: "bank", date: "2026-07-21", amount: 2, description: "利息存入" },
    // Equal sums with no transfer word: a purchase and a bonus, not a transfer.
    { account: "card", date: "2026-07-12", amount: -1500, description: "家具店" },
    { account: "bank", date: "2026-07-13", amount: 1500, description: "獎金" },
  ],
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "finance-test-"))
  mkdirSync(join(dir, "dist"))
  writeFileSync(join(dir, "dist/index.html"), "<html></html>")
  const gate = { start: () => new Response(null, { status: 302 }), callback: async () => { throw new Error("unused") }, live: async () => false, clearState: "" } as unknown as Gate
  app = createApp(loadConfig({ FINANCE_DATA: join(dir, "data"), FINANCE_DIST: join(dir, "dist"), FINANCE_ORIGIN: ORIGIN, FINANCE_TOKEN: TOKEN }), gate, undefined, () => "2026-07-20")
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test("the api and mcp need the token; the page does not", async () => {
  expect((await req("/api/v1/summary", { token: null })).status).toBe(401)
  expect((await req("/api/v1/summary", { token: "wrong" })).status).toBe(401)
  expect((await req("/mcp", { method: "POST", token: null, body: "{}" })).status).toBe(401)
  expect((await req("/api/v1/import", { method: "POST", token: null, headers: { origin: ORIGIN }, body: "{}" })).status).toBe(401)
  expect((await req("/", { token: null })).status).toBe(200)
  expect(await body(req("/api/auth/me", { token: null }))).toEqual({ authenticated: false })
})

test("an import counts every row once, however often it is sent", async () => {
  const first = await body(send(PAYLOAD))
  expect(first.inserted).toBe(PAYLOAD.transactions.length)
  expect(first.duplicates).toBe(0)
  const second = await body(send(PAYLOAD))
  expect(second.inserted).toBe(0)
  expect(second.duplicates).toBe(PAYLOAD.transactions.length)
  const coffee = await body(req("/api/v1/transactions?q=咖啡店"))
  expect(coffee.length).toBe(2)
  expect(coffee[0].merchant).toBe("咖啡店")
})

test("a bad payload changes nothing", async () => {
  const res = await send({ accounts: [{ id: "x", name: "X", kind: "deposit" }], transactions: [{ account: "x", date: "2026/07/01", amount: 1, description: "a" }] })
  expect(res.status).toBe(422)
  expect((await body(req("/api/v1/accounts"))).some((a: { id: string }) => a.id === "x")).toBe(false)
  expect((await send({ transactions: [{ account: "nope", date: "2026-07-01", amount: 1, description: "a" }] })).status).toBe(422)
})

test("a card payment and the bank row behind it are one transfer", async () => {
  const july = await body(req("/api/v1/transactions?month=2026-07"))
  const kind = (description: string) => july.find((t: { description: string }) => t.description === description).kind
  expect(kind("ＣＵＢＥＡｐｐ轉帳繳款")).toBe("transfer")
  expect(july.filter((t: { amount: number }) => t.amount === -4000)[0].kind).toBe("transfer")
  expect(kind("台哥大帳單－網路／語音繳款")).toBe("expense")
  expect(kind("家具店")).toBe("expense")
  expect(kind("獎金")).toBe("income")
})

test("the summary leaves out transfers and counts every other row", async () => {
  const s = await body(req("/api/v1/summary?month=2026-07"))
  // 664+12 and 690 for the plans, 4 deliveries, 2 coffees, the phone bill, the furniture, and a bank row with no category.
  expect(s.spending).toBe(676 + 690 + 800 + 250 + 1206 + 1500 + 9000)
  expect(s.income).toBe(2 + 1500)
  expect(s.net_worth).toBe(47000)
  expect(s.liabilities).toBe(3000)
  expect(s.categories.find((c: { category: string }) => c.category === "Telecom").amount).toBe(1206)
  expect(s.categories.find((c: { category: string }) => c.category === "Uncategorized").amount).toBe(9000 + 1500)
})

test("a year adds up its months", async () => {
  const months = (await body(req("/api/v1/summary"))).months.filter((m: { month: string }) => m.month.startsWith("2026-"))
  const y = await body(req("/api/v1/summary?month=2026"))
  expect(y.month).toBe("2026")
  expect(y.spending).toBe(months.reduce((sum: number, m: { spending: number }) => sum + m.spending, 0))
  expect(y.income).toBe(months.reduce((sum: number, m: { income: number }) => sum + m.income, 0))
  expect(y.categories.reduce((sum: number, c: { amount: number }) => sum + c.amount, 0)).toBe(y.spending)
  expect(y.income_sources.reduce((sum: number, c: { amount: number }) => sum + c.amount, 0)).toBe(y.income)
  for (const period of [y, await body(req("/api/v1/summary?month=2026-07"))]) {
    expect(period.spending_by_account.reduce((sum: number, a: { amount: number }) => sum + a.amount, 0)).toBe(period.spending)
    expect(period.income_kinds.reduce((sum: number, k: { amount: number }) => sum + k.amount, 0)).toBe(period.income)
  }
  expect(y.spending_by_account.map((a: { account: string }) => a.account).length).toBeGreaterThan(1)
})

test("recurring finds both plans of one merchant and skips the delivery app", async () => {
  const r = await body(req("/api/v1/recurring"))
  const plans = r.items.filter((i: { merchant: string }) => i.merchant === "OPENAI*CHATGPT SUBSCR")
  expect(plans.map((p: { day_of_month: number }) => p.day_of_month).sort()).toEqual([16, 9])
  expect(plans.find((p: { day_of_month: number }) => p.day_of_month === 16).next_date).toBe("2026-08-16")
  expect(r.items.some((i: { merchant: string }) => i.merchant === "優步")).toBe(false)
  expect(r.items.every((i: { active: boolean }) => i.active)).toBe(true)
})

test("a card's next due date comes from its closing date when the last statement owed nothing", async () => {
  const [card] = await body(req("/api/v1/cards"))
  expect(card.closing_day).toBe(18)
  expect(card.next_closing_date).toBe("2026-08-18")
  expect(card.next_due_date).toBe("2026-09-02")
  expect(card.payment_day).toBe(5)
})

test("next dates never fall in the past when the statements are old", () => {
  const plan = app.ledger.recurring("2026-11-13").items.find(i => i.day_of_month === 16)!
  expect(plan.next_date).toBe("2026-11-16")
  const [card] = app.ledger.cards("2026-11-19")
  expect(card.next_closing_date).toBe("2026-12-18")
  expect(card.next_due_date).toBe("2027-01-02")
})

test("a category set by hand follows to the merchant's other rows", async () => {
  const [row] = await body(req("/api/v1/transactions?q=咖啡店"))
  const res = await body(req(`/api/v1/transactions/${row.id}`, { method: "PATCH", body: JSON.stringify({ category: "Other" }) }))
  expect(res.same_merchant).toBe(1)
  expect((await body(req("/api/v1/transactions?q=咖啡店"))).every((t: { category: string }) => t.category === "Other")).toBe(true)
  expect((await req(`/api/v1/transactions/${row.id}`, { method: "PATCH", body: JSON.stringify({ category: "Nope" }) })).status).toBe(422)
})

test("a note stays on its row, shows in the list and is found by search", async () => {
  const [row, other] = await body(req("/api/v1/transactions?q=咖啡店"))
  await req(`/api/v1/transactions/${row.id}`, { method: "PATCH", body: JSON.stringify({ note: "  講座鐘點費  " }) })
  const found = await body(req(`/api/v1/transactions?q=${encodeURIComponent("鐘點")}`))
  expect(found.map((t: { id: number }) => t.id)).toEqual([row.id])
  expect(found[0].note).toBe("講座鐘點費")
  expect((await body(req("/api/v1/transactions?q=咖啡店"))).find((t: { id: number }) => t.id === other.id).note).toBeNull()
  expect((await req(`/api/v1/transactions/${row.id}`, { method: "PATCH", body: JSON.stringify({ note: 5 }) })).status).toBe(422)
  // A bad kind or category fails the whole patch: the note in it is not saved either.
  expect((await req(`/api/v1/transactions/${row.id}`, { method: "PATCH", body: JSON.stringify({ note: "改了", category: "Nope" }) })).status).toBe(422)
  expect((await req(`/api/v1/transactions/${row.id}`, { method: "PATCH", body: JSON.stringify({ note: null, kind: "nope" }) })).status).toBe(422)
  expect((await body(req("/api/v1/transactions?q=講座"))).find((t: { id: number }) => t.id === row.id).note).toBe("講座鐘點費")
  await req(`/api/v1/transactions/${row.id}`, { method: "PATCH", body: JSON.stringify({ note: "" }) })
  expect(await body(req(`/api/v1/transactions?q=${encodeURIComponent("鐘點")}`))).toEqual([])
})

test("a tag files one deposit as income or as money paid back, and the summary adds tags up", async () => {
  await req("/api/v1/import", {
    method: "POST",
    body: JSON.stringify({
      batch: "tags-1",
      transactions: [
        { account: "bank", date: "2026-11-05", amount: 1200, description: "學校 GR-1" },
        { account: "bank", date: "2026-11-06", amount: 800, description: "學校 GR-1" },
        { account: "bank", date: "2026-11-07", amount: 500, description: "學校 GR-1" },
      ],
    }),
  })
  const rows = (await body(req("/api/v1/transactions?q=" + encodeURIComponent("學校")))) as { id: number; amount: number; kind: string; tag: string | null }[]
  const by = (amount: number) => rows.find(r => r.amount === amount)!
  const before = (await body(req("/api/v1/summary?month=2026-11"))).income
  expect((await body(req(`/api/v1/transactions/${by(800).id}`, { method: "PATCH", body: JSON.stringify({ tag: "travel" }) }))).same_merchant).toBe(0)
  await req(`/api/v1/transactions/${by(1200).id}`, { method: "PATCH", body: JSON.stringify({ tag: "teaching" }) })
  const after = (await body(req("/api/v1/transactions?q=" + encodeURIComponent("學校")))) as typeof rows
  const now = (amount: number) => after.find(r => r.amount === amount)!
  // Only the tagged rows change: the payer's other deposit keeps its kind and has no tag.
  expect([now(800).kind, now(800).tag]).toEqual(["transfer", "travel"])
  expect([now(1200).kind, now(1200).tag]).toEqual(["income", "teaching"])
  expect([now(500).kind, now(500).tag]).toEqual([by(500).kind, null])
  const summary = await body(req("/api/v1/summary?month=2026-11"))
  expect(summary.income).toBe(before - (by(800).kind === "income" ? 800 : 0))
  expect(summary.tags).toEqual([
    { tag: "teaching", amount: 1200, count: 1, income: true },
    { tag: "travel", amount: 800, count: 1, income: false },
  ])
  // Income by kind: the teaching tag on its own, every untagged deposit as other, travel left out.
  expect(summary.income_kinds.find((k: { kind: string }) => k.kind === "teaching")).toEqual({ kind: "teaching", amount: 1200, count: 1 })
  expect(summary.income_kinds.some((k: { kind: string }) => k.kind === "travel")).toBe(false)
  expect(summary.income_kinds.reduce((sum: number, k: { amount: number }) => sum + k.amount, 0)).toBe(summary.income)
  expect((await req(`/api/v1/transactions/${by(500).id}`, { method: "PATCH", body: JSON.stringify({ tag: "bonus" }) })).status).toBe(422)
  const [spent] = await body(req("/api/v1/transactions?q=咖啡店"))
  expect((await req(`/api/v1/transactions/${spent.id}`, { method: "PATCH", body: JSON.stringify({ tag: "refund" }) })).status).toBe(422)
  await req(`/api/v1/transactions/${by(800).id}`, { method: "PATCH", body: JSON.stringify({ tag: null }) })
  expect((await body(req("/api/v1/summary?month=2026-11"))).tags.map((t: { tag: string }) => t.tag)).toEqual(["teaching"])
  await req("/api/v1/batches/tags-1/revert", { method: "POST" })
})

test("mcp lists its tools and answers a call", async () => {
  expect((await mcp("initialize", { protocolVersion: "2025-06-18" })).result.serverInfo.name).toBe("finance")
  expect((await mcp("tools/list")).result.tools.map((t: { name: string }) => t.name)).toContain("get_recurring")
  const cards = JSON.parse((await mcp("tools/call", { name: "get_cards", arguments: {} })).result.content[0].text)
  expect(cards[0].id).toBe("card")
  expect((await mcp("tools/call", { name: "set_category", arguments: { id: 999999 } })).result.isError).toBe(true)
})

test("the model's answer counts at once, and a person can still change it", async () => {
  const unsorted = app.ledger.unsorted()
  expect(unsorted.map(u => u.merchant)).toContain("行銀跨轉")
  expect(unsorted.every(u => !("amount" in u))).toBe(true)
  // A merchant with no answer, as after a failed call, is asked again; a null answer is not.
  expect(app.ledger.sort([])).toBe(0)
  expect(app.ledger.unsorted().length).toBe(unsorted.length)
  const others = unsorted.filter(u => u.merchant !== "行銀跨轉").map(u => ({ merchant: u.merchant, category: null }))
  // A null answer files Income or Other by the row's sign: the furniture and the bonus here.
  expect(app.ledger.sort([{ merchant: "行銀跨轉", category: "Transfer" }, ...others])).toBe(1 + others.length)
  expect((await body(req("/api/v1/transactions?inbox=1"))).length).toBe(0)
  expect((await body(req("/api/v1/transactions?q=獎金")))[0].category).toBe("Income")
  expect(app.ledger.unsorted()).toEqual([])
  // The transfer left spending.
  expect((await body(req("/api/v1/summary?month=2026-07"))).spending).toBe(676 + 690 + 800 + 250 + 1206 + 1500)
  expect((await req("/api/v1/suggestions", { method: "POST" })).status).toBe(404)
})

test("money sent from a bank to an account number is spent, and old rows settle at start", async () => {
  await send({ source: "to-account", transactions: [
    { account: "bank", date: "2026-06-02", amount: -5000, description: "行銀非約跨轉 國＊銀 013 0000699517***924" },
    { account: "bank", date: "2026-06-03", amount: -80, description: "轉帳支取 街口支付扣款" },
  ] })
  const june = await body(req("/api/v1/transactions?month=2026-06"))
  expect(june.find((t: { amount: number }) => t.amount === -5000).kind).toBe("expense")
  expect(june.find((t: { amount: number }) => t.amount === -80).kind).toBe("expense")
  // As the old rule left it: a transfer. And a row the model once left open.
  app.db.exec("update transactions set kind = 'transfer', category = null, category_source = 'rule' where amount = -500000")
  app.db.exec("update transactions set category_source = 'model' where amount = -8000")
  expect(app.ledger.settle()).toBe(2)
  const sent = (await body(req("/api/v1/transactions?month=2026-06"))).find((t: { amount: number }) => t.amount === -5000)
  expect([sent.kind, sent.category]).toEqual(["expense", "Other"])
  expect((await body(req("/api/v1/transactions?month=2026-06"))).find((t: { amount: number }) => t.amount === -80).category).toBe("Other")
  expect(app.ledger.settle()).toBe(0)
})

test("a category on one transfer the model made brings back the merchant's others", async () => {
  await send({ source: "more", transactions: [{ account: "bank", date: "2026-07-22", amount: -700, description: "行銀跨轉" }] })
  app.ledger.sort([{ merchant: "行銀跨轉", category: "Transfer" }])
  const rows = await body(req("/api/v1/transactions?q=行銀跨轉"))
  const [first] = rows.filter((t: { amount: number }) => t.amount === -9000)
  expect(rows.filter((t: { amount: number; kind: string }) => [-9000, -700].includes(t.amount)).every((t: { kind: string }) => t.kind === "transfer")).toBe(true)
  const res = await body(req(`/api/v1/transactions/${first.id}`, { method: "PATCH", body: JSON.stringify({ category: "Housing" }) }))
  expect(res.same_merchant).toBe(1)
  const s = await body(req("/api/v1/summary?month=2026-07"))
  expect(s.spending).toBe(676 + 690 + 800 + 250 + 1206 + 1500 + 9000 + 700)
  expect(s.categories.find((c: { category: string }) => c.category === "Housing").amount).toBe(9700)
  // Next month's row of the merchant takes the hand-set category without asking the model.
  await send({ source: "august", transactions: [{ account: "bank", date: "2026-08-10", amount: -9000, description: "行銀跨轉" }] })
  expect(app.ledger.unsorted().some(u => u.merchant === "行銀跨轉")).toBe(false)
  expect((await body(req("/api/v1/transactions?month=2026-08&q=行銀跨轉")))[0].category).toBe("Housing")
  // The row paired with the card payment was never the model's: it stays a transfer.
  expect((await body(req("/api/v1/transactions?q=行銀跨轉"))).find((t: { amount: number }) => t.amount === -4000).kind).toBe("transfer")
  // One row marked a transfer by hand leaves the merchant's rows that already have a category alone.
  const [small] = (await body(req("/api/v1/transactions?q=行銀跨轉"))).filter((t: { amount: number }) => t.amount === -700)
  await req(`/api/v1/transactions/${small.id}`, { method: "PATCH", body: JSON.stringify({ kind: "transfer" }) })
  const after = await body(req("/api/v1/transactions?q=行銀跨轉"))
  expect(after.find((t: { amount: number }) => t.amount === -700).kind).toBe("transfer")
  expect(after.find((t: { amount: number; date: string }) => t.amount === -9000 && t.date === "2026-07-10").category).toBe("Housing")
  expect(after.find((t: { amount: number; date: string }) => t.amount === -9000 && t.date === "2026-08-10").category).toBe("Housing")
})

test("the old suggestion column is applied once and never over a hand-set row", async () => {
  const { openDb } = await import("./db")
  const path = join(dir, "old.db")
  const old = openDb(path)
  old.exec("alter table transactions add column suggestion text")
  old.exec("insert into accounts (id, name, kind, created_at) values ('bank', 'Bank', 'deposit', 0)")
  const add = old.query("insert into transactions (account_id, date, amount, description, merchant, kind, category, category_source, external_id, created_at, suggestion) values ('bank', '2026-07-01', -100, ?, ?, 'expense', ?, ?, ?, 0, ?)")
  add.run("a", "a", null, null, "1", "Transfer")
  add.run("b", "b", null, null, "2", "Food")
  add.run("c", "c", null, "user", "3", "Transfer")
  add.run("d", "d", "Other", "user", "4", "Food")
  old.close()
  const db = openDb(path)
  const rows = db.query("select merchant, kind, category, category_source from transactions order by merchant").all()
  expect(rows).toEqual([
    { merchant: "a", kind: "transfer", category: null, category_source: "model" },
    { merchant: "b", kind: "expense", category: "Food", category_source: "model" },
    { merchant: "c", kind: "expense", category: null, category_source: "user" },
    { merchant: "d", kind: "expense", category: "Other", category_source: "user" },
  ])
  db.close()
  expect(() => openDb(path).close()).not.toThrow()
})

test("a reverted batch leaves the ledger exactly as it was", async () => {
  const { Database } = await import("bun:sqlite")
  const db = new Database(join(dir, "data", "finance.db"), { readonly: true })
  const dump = () =>
    JSON.stringify(
      ["accounts", "balances", "statements"].map(t => db.query(`select * from ${t} order by 1, 2`).all()).concat([db.query("select id, account_id, date, amount, kind, category, category_source from transactions order by id").all()]),
    )
  // An older row from another batch, for this batch to pair as a transfer.
  await body(send({ transactions: [{ account: "bank", date: "2026-07-15", amount: -777, description: "行銀跨轉" }] }))
  const before = dump()
  const batch = "mail-test-1"
  const sent = await body(
    send({
      batch,
      source: "mail",
      accounts: [
        { id: "bank", name: "Bank renamed", kind: "deposit" },
        { id: "fresh", name: "Fresh", kind: "deposit" },
      ],
      balances: [
        { account: "bank", date: "2026-07-31", amount: 1 },
        { account: "fresh", date: "2026-07-31", amount: 5 },
      ],
      statements: [{ account: "card", period: "2026-07", closing_date: "2026-07-18", due_date: "2026-08-03", amount_due: 1 }],
      transactions: [
        { account: "card", date: "2026-07-16", amount: 777, description: "轉帳繳款" },
        { account: "fresh", date: "2026-07-11", amount: 3, description: "利息存入" },
      ],
    }),
  )
  expect(sent.batch).toBe(batch)
  expect(sent.inserted).toBe(2)
  expect(sent.transfers).toBeGreaterThan(0)
  expect(db.query("select kind from transactions where amount = -77700").get()).toEqual({ kind: "transfer" })
  expect(dump()).not.toBe(before)

  // A later import moves one value again: revert keeps that one.
  await body(send({ balances: [{ account: "fresh", date: "2026-07-31", amount: 6 }] }))
  const listed = await body(req("/api/v1/batches"))
  expect(listed.find((b: { id: string }) => b.id === batch).rows).toBe(2)
  const undone = await body(req(`/api/v1/batches/${batch}/revert`, { method: "POST" }))
  // The later import owns the balance of "fresh" now, and the account stays because that balance uses it: 2 values kept.
  expect(undone).toMatchObject({ batch, removed: 2, kept: 2 })
  // Everything else is back: the seeded row is an expense again, the bank's name, balance and the card statement are as they were.
  const rest = JSON.parse(dump())
  const was = JSON.parse(before)
  expect(rest[0].filter((a: { id: string }) => a.id !== "fresh")).toEqual(was[0])
  expect(rest[1].filter((b: { account_id: string }) => b.account_id !== "fresh")).toEqual(was[1])
  expect(rest.slice(2)).toEqual(was.slice(2))
  expect(db.query("select kind from transactions where amount = -77700").get()).toEqual({ kind: "expense" })
  db.close()
})

test("a batch cannot be reverted twice or reused after a revert", async () => {
  expect((await req("/api/v1/batches/mail-test-1/revert", { method: "POST" })).status).toBe(409)
  expect((await send({ batch: "mail-test-1", transactions: [] })).status).toBe(409)
  expect((await req("/api/v1/batches/nope/revert", { method: "POST" })).status).toBe(404)
  expect((await send({ batch: "Bad Name", transactions: [] })).status).toBe(422)
})

test("a batch with no outside change reverts to the same tables", async () => {
  const { Database } = await import("bun:sqlite")
  const db = new Database(join(dir, "data", "finance.db"), { readonly: true })
  const dump = () => JSON.stringify(["accounts", "balances", "statements", "transactions"].map(t => db.query(`select * from ${t} order by 1, 2`).all()))
  const before = dump()
  await body(
    send({
      batch: "mail-test-2",
      accounts: [{ id: "bank", name: "Other name", kind: "deposit" }],
      balances: [{ account: "bank", date: "2026-07-31", amount: 7 }],
      statements: [{ account: "card", period: "2026-08", closing_date: "2026-08-18", due_date: null, amount_due: 2 }],
      transactions: [{ account: "bank", date: "2026-07-12", amount: -9000, description: "轉帳" }],
    }),
  )
  expect(dump()).not.toBe(before)
  expect(await body(req("/api/v1/batches/mail-test-2/revert", { method: "POST" }))).toMatchObject({ removed: 1, kept: 0 })
  expect(dump()).toBe(before)
  db.close()
})

test("revert follows each value's history, not only its current value", async () => {
  const bal = async () => (await body(req("/api/v1/accounts"))).find((a: { id: string }) => a.id === "bank").balance
  const put = (batch: string, amount: number) => send({ batch, balances: [{ account: "bank", date: "2026-09-30", amount }] })
  const revert = (batch: string) => body(req(`/api/v1/batches/${batch}/revert`, { method: "POST" }))
  // A, B and C write 10, 20 and 10 to a balance nobody had: taking A back leaves C's.
  await put("h-a", 10)
  await put("h-b", 20)
  await put("h-c", 10)
  await revert("h-a")
  expect(await bal()).toBe(10)
  // Then C and B go: nothing any live batch wrote is left, so the balance is gone.
  await revert("h-c")
  expect(await bal()).toBe(20)
  await revert("h-b")
  expect((await bal()) === 20).toBe(false)
  // 5 before, A writes 10, B writes 20; A then B go: back to 5, never to A's 10.
  await put("h-d", 5)
  await put("h-e", 10)
  await put("h-f", 20)
  await revert("h-e")
  await revert("h-f")
  expect(await bal()).toBe(5)
})

test("taking back either side of a transfer unpairs the other", async () => {
  const kind = async (amount: number) => (await body(req("/api/v1/transactions?month=2026-10"))).find((t: { amount: number }) => t.amount === amount)?.kind
  await send({ batch: "p-out", transactions: [{ account: "bank", date: "2026-10-03", amount: -2500, description: "行銀跨轉" }] })
  await send({ batch: "p-in", transactions: [{ account: "card", date: "2026-10-04", amount: 2500, description: "跨行轉入" }] })
  expect(await kind(-2500)).toBe("transfer")
  expect(await kind(2500)).toBe("transfer")
  await body(req("/api/v1/batches/p-out/revert", { method: "POST" }))
  expect(await kind(-2500)).toBeUndefined()
  // The card payment is no longer half of a transfer: it is filed as it was when it came in.
  const back = await body(req("/api/v1/transactions?month=2026-10"))
  expect(back.find((t: { amount: number }) => t.amount === 2500).kind).toBe("expense")
})

test("a merchant choice that reaches an older row comes back off on revert", async () => {
  await send({ batch: "f-old", transactions: [{ account: "bank", date: "2026-10-10", amount: -300, description: "測試商店甲" }] })
  const old = (await body(req("/api/v1/transactions?q=測試商店甲")))[0]
  // A row of the same merchant, set by hand to a transfer, after the older one came in without a category.
  const { Database } = await import("bun:sqlite")
  const db = new Database(join(dir, "data", "finance.db"))
  db.query("update transactions set category = null, category_source = null where id = ?").run(old.id)
  await send({ batch: "f-hand", transactions: [{ account: "bank", date: "2026-10-11", amount: -400, description: "測試商店甲" }] })
  const hand = (await body(req("/api/v1/transactions?q=測試商店甲"))).find((t: { amount: number }) => t.amount === -400)
  await req(`/api/v1/transactions/${hand.id}`, { method: "PATCH", body: JSON.stringify({ kind: "transfer" }) })
  db.query("update transactions set kind = 'expense', category = null, category_source = null where id = ?").run(old.id)
  const empty = await body(send({ batch: "f-empty", transactions: [] }))
  expect(empty.inserted).toBe(0)
  expect(db.query("select kind from transactions where id = ?").get(old.id)).toEqual({ kind: "transfer" })
  expect(await body(req("/api/v1/batches/f-empty/revert", { method: "POST" }))).toMatchObject({ restored: 1 })
  expect(db.query("select kind, category_source from transactions where id = ?").get(old.id)).toEqual({ kind: "expense", category_source: null })
  db.close()
})

test("a reverted batch's ids are never given to new rows", async () => {
  await send({ batch: "i-a", transactions: [{ account: "bank", date: "2026-10-20", amount: -11, description: "編號測試" }] })
  const first = (await body(req("/api/v1/transactions?q=編號測試")))[0].id
  await body(req("/api/v1/batches/i-a/revert", { method: "POST" }))
  await send({ batch: "i-b", transactions: [{ account: "bank", date: "2026-10-21", amount: -12, description: "編號測試二" }] })
  const second = (await body(req("/api/v1/transactions?q=編號測試二")))[0].id
  expect(second).toBeGreaterThan(first)
  // A stale edit of the old id finds nothing.
  expect((await req(`/api/v1/transactions/${first}`, { method: "PATCH", body: JSON.stringify({ category: "Food" }) })).status).toBe(404)
})

test("a row another batch sent again stays when the first batch goes", async () => {
  const row = { account: "bank", date: "2026-10-25", amount: -66, description: "重送測試" }
  await send({ batch: "c-a", transactions: [row] })
  expect((await body(send({ batch: "c-b", transactions: [row] }))).duplicates).toBe(1)
  expect(await body(req("/api/v1/batches/c-a/revert", { method: "POST" }))).toMatchObject({ removed: 0, handed: 1 })
  expect((await body(req("/api/v1/transactions?q=重送測試"))).length).toBe(1)
  expect(await body(req("/api/v1/batches/c-b/revert", { method: "POST" }))).toMatchObject({ removed: 1 })
  expect((await body(req("/api/v1/transactions?q=重送測試"))).length).toBe(0)
})

test("a row stays while any batch still in place sent it", async () => {
  const row = { account: "bank", date: "2026-10-26", amount: -67, description: "三批重送" }
  await send({ batch: "d-a", transactions: [row] })
  await send({ batch: "d-b", transactions: [row] })
  await send({ batch: "d-c", transactions: [row] })
  await body(req("/api/v1/batches/d-a/revert", { method: "POST" }))
  // d-c held the row; it passes to d-b, which still sent it.
  expect(await body(req("/api/v1/batches/d-c/revert", { method: "POST" }))).toMatchObject({ removed: 0, handed: 1 })
  expect((await body(req("/api/v1/transactions?q=三批重送"))).length).toBe(1)
  expect(await body(req("/api/v1/batches/d-b/revert", { method: "POST" }))).toMatchObject({ removed: 1, handed: 0 })
  expect((await body(req("/api/v1/transactions?q=三批重送"))).length).toBe(0)
})

test("a revert removes the accounts its batch made, after their balances", async () => {
  await send({
    batch: "n-a",
    accounts: [{ id: "n-new", name: "New", kind: "deposit" }],
    balances: [{ account: "n-new", date: "2026-07-31", amount: 5 }],
  })
  expect(await body(req("/api/v1/batches/n-a/revert", { method: "POST" }))).toMatchObject({ kept: 0 })
  expect((await body(req("/api/v1/accounts"))).some((a: { id: string }) => a.id === "n-new")).toBe(false)
})

test("a revert stops at a value set outside any import", async () => {
  const put = (batch: string, amount: number) => send({ batch, balances: [{ account: "bank", date: "2026-11-30", amount }] })
  await put("o-a", 10)
  await body(req("/api/v1/batches/o-a/revert", { method: "POST" }))
  // Someone sets the balance by hand, then a batch writes over it.
  const { Database } = await import("bun:sqlite")
  const db = new Database(join(dir, "data", "finance.db"))
  db.query("insert into balances (account_id, date, amount) values ('bank', '2026-11-30', 4200)").run()
  await put("o-b", 30)
  expect(await body(req("/api/v1/batches/o-b/revert", { method: "POST" }))).toMatchObject({ restored: 1 })
  expect(db.query("select amount from balances where account_id = 'bank' and date = '2026-11-30'").get()).toEqual({ amount: 4200 })
  db.close()
})

test("bad input to the batch routes is a 4xx, not a crash", async () => {
  expect((await req("/api/v1/batches?limit=abc")).status).toBe(200)
  expect((await req("/api/v1/batches/%E0%A4%A/revert", { method: "POST" })).status).toBe(404)
})

describe("revert keeps pairs and claims straight", () => {
  const month = async (m: string) => (await body(req(`/api/v1/transactions?month=${m}`))) as { account_id: string; amount: number; kind: string }[]
  const kindOf = async (m: string, account: string, amount: number) => (await month(m)).find(t => t.account_id === account && t.amount === amount)?.kind
  const revert = (batch: string) => body(req(`/api/v1/batches/${batch}/revert`, { method: "POST" }))

  test("a paired row another batch sent again keeps its pair when the first batch goes (#36)", async () => {
    await send({ batch: "q-r", transactions: [{ account: "bank", date: "2026-09-05", amount: -1401, description: "行銀跨轉" }] })
    const x = { account: "card", date: "2026-09-06", amount: 1401, description: "跨行轉入" }
    await send({ batch: "q-a", transactions: [x] })
    await send({ batch: "q-b", transactions: [x] })
    expect(await revert("q-a")).toMatchObject({ handed: 1 })
    expect(await kindOf("2026-09", "card", 1401)).toBe("transfer")
    expect(await kindOf("2026-09", "bank", -1401)).toBe("transfer")
    // The batch that kept the row now takes the pair back with it.
    await revert("q-b")
    expect(await kindOf("2026-09", "card", 1401)).toBeUndefined()
    expect(await kindOf("2026-09", "bank", -1401)).toBe("expense")
  })

  test("a deposit a later import paired with another withdrawal stays a transfer (#39)", async () => {
    await send({ batch: "w-b", transactions: [{ account: "card", date: "2026-09-12", amount: 1402, description: "跨行轉入" }] })
    const alone = await kindOf("2026-09", "card", 1402)
    await send({ batch: "w-a", transactions: [{ account: "bank", date: "2026-09-12", amount: -1402, description: "行銀跨轉" }] })
    await send({ batch: "w-c", transactions: [{ account: "bank", date: "2026-09-11", amount: -1402, description: "行銀跨轉 2" }] })
    await revert("w-a")
    expect(await kindOf("2026-09", "card", 1402)).toBe("transfer")
    expect((await month("2026-09")).filter(t => t.amount === -1402).map(t => t.kind)).toEqual(["transfer"])
    // Then its new partner goes too: the deposit is filed as before, not a transfer with no other side.
    await revert("w-c")
    expect(await kindOf("2026-09", "card", 1402)).toBe(alone)
    expect(alone).not.toBe("transfer")
  })

  test("a withdrawal re-paired with another deposit stands alone once both deposits go (#39)", async () => {
    await send({ batch: "v-b", transactions: [{ account: "bank", date: "2026-09-15", amount: -1403, description: "行銀跨轉" }] })
    await send({ batch: "v-a", transactions: [{ account: "card", date: "2026-09-15", amount: 1403, description: "跨行轉入" }] })
    await send({ batch: "v-c", transactions: [{ account: "card", date: "2026-09-14", amount: 1403, description: "跨行轉入 2" }] })
    await revert("v-a")
    expect(await kindOf("2026-09", "bank", -1403)).toBe("transfer")
    await revert("v-c")
    expect(await kindOf("2026-09", "bank", -1403)).toBe("expense")
  })

  test("a handed row whose partner went and that a later import re-paired stands alone once that import goes", async () => {
    await send({ batch: "g-r", transactions: [{ account: "bank", date: "2026-06-12", amount: -1407, description: "行銀跨轉" }] })
    const x = { account: "card", date: "2026-06-12", amount: 1407, description: "跨行轉入" }
    await send({ batch: "g-a", transactions: [x] })
    const alone = await body(req("/api/v1/transactions?month=2026-06")) as { amount: number; kind: string }[]
    expect(alone.find(t => t.amount === 1407)?.kind).toBe("transfer")
    await send({ batch: "g-b", transactions: [x] })
    await send({ batch: "g-c", transactions: [{ account: "bank", date: "2026-06-11", amount: -1407, description: "行銀跨轉 2" }] })
    await revert("g-r")
    expect(await kindOf("2026-06", "card", 1407)).toBe("transfer")
    await revert("g-c")
    expect(await kindOf("2026-06", "card", 1407)).not.toBe("transfer")
  })

  test("a settled notice handed to the batch that sent it again takes its pair along", async () => {
    await send({ batch: "h-w", transactions: [{ account: "bank", date: "2026-08-10", amount: -1404, description: "行銀跨轉" }] })
    const n = { account: "card", date: "2026-08-10", amount: 1404, description: "暫記轉入", external_id: "notice:h-1:0", provisional: true }
    await send({ batch: "h-n", transactions: [n] })
    const alone = (await month("2026-08")).find(t => t.amount === 1404)
    expect(alone?.kind).toBe("transfer")
    await send({ batch: "h-s", transactions: [{ account: "card", date: "2026-08-10", amount: 1404, description: "跨行轉入" }] })
    await send({ batch: "h-r", transactions: [n] })
    await revert("h-n")
    await revert("h-s")
    expect(await kindOf("2026-08", "card", 1404)).toBe("transfer")
    // The withdrawal goes: the notice that came back stands alone.
    await revert("h-w")
    expect(await kindOf("2026-08", "card", 1404)).not.toBe("transfer")
  })

  test("a withdrawal filed by hand as spending no longer holds its old partner as a transfer", async () => {
    await send({ batch: "u-b", transactions: [{ account: "card", date: "2026-08-20", amount: 1405, description: "跨行轉入" }] })
    const alone = await kindOf("2026-08", "card", 1405)
    await send({ batch: "u-a", transactions: [{ account: "bank", date: "2026-08-20", amount: -1405, description: "行銀跨轉" }] })
    await send({ batch: "u-c", transactions: [{ account: "bank", date: "2026-08-19", amount: -1405, description: "手動分類測試" }] })
    const later = (await body(req(`/api/v1/transactions?q=${encodeURIComponent("手動分類測試")}`))) as { id: number }[]
    expect((await req(`/api/v1/transactions/${later[0].id}`, { method: "PATCH", body: JSON.stringify({ category: "Food" }) })).status).toBe(200)
    await revert("u-a")
    expect(await kindOf("2026-08", "card", 1405)).toBe(alone)
  })

  test("a pair a later import superseded does not hold a deposit as a transfer", async () => {
    await send({ batch: "s-1", transactions: [{ account: "card", date: "2026-07-22", amount: 1406, description: "跨行轉入 1" }] })
    const alone = await kindOf("2026-07", "card", 1406)
    await send({ batch: "s-2", transactions: [{ account: "bank", date: "2026-07-22", amount: -1406, description: "行銀跨轉 1" }] })
    await send({ batch: "s-3", transactions: [{ account: "bank", date: "2026-07-21", amount: -1406, description: "行銀跨轉 2" }] })
    await send({ batch: "s-4", transactions: [{ account: "card", date: "2026-07-21", amount: 1406, description: "跨行轉入 2" }] })
    await revert("s-2")
    // One withdrawal is left: it pairs with one deposit, and the other deposit stands alone.
    const kinds = (await month("2026-07")).filter(t => Math.abs(t.amount) === 1406).map(t => t.kind)
    expect(kinds.filter(k => k === "transfer").length).toBe(2)
    expect(kinds).toContain(alone!)
  })

  /** Every transfer left has another side: as many transfers in as out, for this amount in this month. */
  const balanced = async (m: string, amount: number) => {
    const t = (await month(m)).filter(r => Math.abs(r.amount) === amount && r.kind === "transfer")
    expect(t.filter(r => r.amount > 0).length).toBe(t.filter(r => r.amount < 0).length)
  }
  const tx = (batch: string, rows: { account: string; date: string; amount: number; description: string; external_id?: string; provisional?: boolean }[]) => send({ batch, transactions: rows })

  test("after both a pair and its re-pairing batch go, no transfer is left alone", async () => {
    await tx("o-0", [{ account: "card", date: "2024-07-11", amount: 1000, description: "跨行轉入" }])
    await tx("o-1", [{ account: "card", date: "2024-07-11", amount: 1000, description: "跨行轉入 2" }])
    await tx("o-2", [{ account: "bank", date: "2024-07-12", amount: -1000, description: "行銀跨轉" }])
    await tx("o-3", [{ account: "bank", date: "2024-07-11", amount: -1000, description: "行銀跨轉 2" }])
    await tx("o-4", [{ account: "bank", date: "2024-07-11", amount: -1000, description: "行銀跨轉 3" }])
    await revert("o-0")
    await balanced("2024-07", 1000)
    await revert("o-4")
    await balanced("2024-07", 1000)
  })

  test("a card payment that took over a pair leaves the old deposit standing alone", async () => {
    await tx("cp-1", [{ account: "card", date: "2024-05-22", amount: 1408, description: "跨行轉入 1" }])
    await tx("cp-2", [{ account: "bank", date: "2024-05-22", amount: -1408, description: "行銀跨轉 1" }])
    await tx("cp-3", [{ account: "bank", date: "2024-05-21", amount: -1408, description: "行銀跨轉 2" }])
    await tx("cp-4", [{ account: "card", date: "2024-05-21", amount: 1408, description: "信用卡繳款" }])
    await revert("cp-2")
    await balanced("2024-05", 1408)
  })

  test("re-pairs between rows already transfers are undone too", async () => {
    await tx("rp-1", [{ account: "bank", date: "2024-01-13", amount: -1409, description: "行銀跨轉" }, { account: "card", date: "2024-01-13", amount: 1409, description: "跨行轉入" }])
    await tx("rp-2", [{ account: "bank", date: "2024-01-12", amount: -1409, description: "行銀跨轉 2" }])
    await tx("rp-3", [{ account: "card", date: "2024-01-10", amount: 1409, description: "跨行轉入 2" }])
    await tx("rp-4", [{ account: "bank", date: "2024-01-11", amount: -1409, description: "行銀跨轉 3" }, { account: "card", date: "2024-01-14", amount: 1409, description: "跨行轉入 3" }])
    await revert("rp-2")
    await balanced("2024-01", 1409)
  })

  test("a handed deposit stands alone once its settled notice and statement both go", async () => {
    await tx("hn-n", [{ account: "bank", date: "2024-02-11", amount: -1410, description: "行銀跨轉", external_id: "notice:hn:0", provisional: true }])
    const deposit = { account: "card", date: "2024-02-14", amount: 1410, description: "跨行轉入" }
    await tx("hn-d", [deposit])
    await tx("hn-s", [{ account: "bank", date: "2024-02-14", amount: -1410, description: "行銀跨轉" }])
    await tx("hn-r", [deposit])
    await revert("hn-d")
    await revert("hn-n")
    await revert("hn-s")
    expect(await kindOf("2024-02", "card", 1410)).not.toBe("transfer")
    await balanced("2024-02", 1410)
  })

  test("a category set by hand survives the reverts of the pairing batches", async () => {
    await tx("hc-w", [{ account: "bank", date: "2024-03-12", amount: -1411, description: "行銀跨轉" }])
    await tx("hc-1", [{ account: "card", date: "2024-03-12", amount: 1411, description: "跨行轉入" }])
    await tx("hc-2", [{ account: "card", date: "2024-03-11", amount: 1411, description: "跨行轉入 2" }])
    const w = (await month("2024-03")).find(t => t.amount === -1411) as unknown as { id: number }
    expect((await req(`/api/v1/transactions/${w.id}`, { method: "PATCH", body: JSON.stringify({ category: "Food" }) })).status).toBe(200)
    await revert("hc-1")
    await revert("hc-2")
    const after = (await body(req("/api/v1/transactions?month=2024-03"))) as { amount: number; category: string | null }[]
    expect(after.find(t => t.amount === -1411)?.category).toBe("Food")
  })

  test("a conflicting row with its own id does not shift the id of a row sent again", async () => {
    await tx("sh-a", [
      { account: "bank", date: "2024-04-01", amount: -100, description: "位移測試大額", external_id: "sh-1" },
      { account: "bank", date: "2024-04-02", amount: -5, description: "位移測試咖啡" },
    ])
    expect(await body(tx("sh-b", [
      { account: "bank", date: "2024-04-02", amount: -5, description: "位移測試咖啡", external_id: "sh-1" },
      { account: "bank", date: "2024-04-02", amount: -5, description: "位移測試咖啡" },
    ]))).toMatchObject({ conflicts: 1, duplicates: 1, inserted: 0 })
  })

  test("the same id with other values is a conflict, not a claim (#38)", async () => {
    await send({ batch: "k-a", transactions: [{ account: "bank", date: "2026-09-20", amount: -100, description: "衝突測試", external_id: "k-1" }] })
    expect(await body(send({ batch: "k-b", transactions: [{ account: "bank", date: "2026-09-20", amount: -20, description: "衝突測試", external_id: "k-1" }] }))).toMatchObject({ conflicts: 1, duplicates: 0 })
    expect(await revert("k-a")).toMatchObject({ removed: 1, handed: 0 })
    expect((await body(req("/api/v1/transactions?q=衝突測試"))).length).toBe(0)
  })

  test("a conflicting row does not stretch the statement over a notice", async () => {
    await send({ batch: "x-a", transactions: [{ account: "card", date: "2026-07-10", amount: -60, description: "範圍測試", external_id: "x-1" }] })
    await send({ batch: "x-n", transactions: [{ account: "card", date: "2026-07-14", amount: -51, description: "範圍暫記", external_id: "notice:x-n:0", provisional: true }] })
    const r = await body(send({ batch: "x-s", transactions: [
      { account: "card", date: "2026-07-12", amount: -51, description: "範圍對帳" },
      { account: "card", date: "2026-07-15", amount: -60, description: "範圍測試", external_id: "x-1" },
    ] }))
    expect(r).toMatchObject({ conflicts: 1, replaced: 0 })
    expect((await body(req(`/api/v1/transactions?q=${encodeURIComponent("範圍暫記")}`))).length).toBe(1)
  })
})

describe("provisional rows from bank notices", () => {
  const rows = async (q: string) => (await body(req(`/api/v1/transactions?q=${encodeURIComponent(q)}`))) as { id: number; amount: number; kind: string; category: string | null; provisional: boolean }[]
  const notice = (batch: string, date: string, amount: number, description: string, n = 0) =>
    body(send({ batch, transactions: [{ account: "card", date, amount, description, external_id: `notice:${batch}:${n}`, provisional: true }] }))
  const statement = (batch: string, transactions: { date: string; amount: number; description: string }[]) =>
    body(send({ batch, transactions: transactions.map(t => ({ account: "card", ...t })) }))
  const revert = (batch: string) => body(req(`/api/v1/batches/${batch}/revert`, { method: "POST" }))

  test("a statement row replaces the notice row, and a revert brings it back with its id", async () => {
    await notice("pn-a", "2026-12-01", -1301, "暫記商店甲")
    const [first] = await rows("暫記商店甲")
    expect(first).toMatchObject({ provisional: true, amount: -1301 })
    expect(await statement("ps-a", [{ date: "2026-12-02", amount: -1301, description: "暫記商店甲 台北" }])).toMatchObject({ inserted: 1, replaced: 1 })
    expect((await rows("暫記商店甲")).map(r => r.provisional)).toEqual([false])
    expect(await revert("ps-a")).toMatchObject({ removed: 1, restored: 1 })
    const back = await rows("暫記商店甲")
    expect(back).toEqual([first])
    expect(await revert("pn-a")).toMatchObject({ removed: 1 })
    expect(await rows("暫記商店甲")).toEqual([])
  })

  test("a notice after its statement row is settled, not added, and comes back if the statement goes", async () => {
    await statement("ps-b", [{ date: "2026-12-03", amount: -1302, description: "暫記商店乙" }])
    expect(await notice("pn-b", "2026-12-01", -1302, "暫記商店乙")).toMatchObject({ inserted: 0, settled: 1 })
    // Sent again: still one row.
    expect(await notice("pn-b", "2026-12-01", -1302, "暫記商店乙")).toMatchObject({ inserted: 0, duplicates: 1 })
    expect((await rows("暫記商店乙")).length).toBe(1)
    expect(await revert("ps-b")).toMatchObject({ removed: 1, restored: 1 })
    expect((await rows("暫記商店乙")).map(r => r.provisional)).toEqual([true])
    await revert("pn-b")
    expect(await rows("暫記商店乙")).toEqual([])
  })

  test("two equal notices and one statement row: one notice row stays and is counted", async () => {
    await notice("pn-c", "2026-12-10", -1303, "暫記商店丙", 0)
    await notice("pn-c", "2026-12-10", -1303, "暫記商店丙", 1)
    const sent = await statement("ps-c", [
      { date: "2026-12-10", amount: -1303, description: "暫記商店丙" },
      { date: "2026-12-28", amount: -99, description: "暫記期末" },
    ])
    expect(sent).toMatchObject({ replaced: 1, unmatched: 1 })
    expect((await rows("暫記商店丙")).map(r => r.provisional).sort()).toEqual([false, true])
  })

  test("a category set by hand on the notice row holds for the statement row", async () => {
    await notice("pn-d", "2026-12-12", -1304, "暫記商店丁")
    const [row] = await rows("暫記商店丁")
    await req(`/api/v1/transactions/${row.id}`, { method: "PATCH", body: JSON.stringify({ category: "Health" }) })
    await statement("ps-d", [{ date: "2026-12-12", amount: -1304, description: "暫記商店丁" }])
    expect(await rows("暫記商店丁")).toMatchObject([{ provisional: false, category: "Health" }])
  })

  test("a row paired with the notice row pairs with the statement row, and back on revert", async () => {
    const kind = async (account: string, amount: number) => ((await body(req("/api/v1/transactions?month=2026-12"))) as { account_id: string; amount: number; kind: string }[]).find(t => t.account_id === account && t.amount === amount)?.kind
    await send({ batch: "pp-bank", transactions: [{ account: "bank", date: "2026-12-15", amount: -1305, description: "行銀跨轉" }] })
    await notice("pn-e", "2026-12-15", 1305, "跨行轉入")
    expect(await kind("bank", -1305)).toBe("transfer")
    await statement("ps-e", [{ date: "2026-12-16", amount: 1305, description: "跨行轉入" }])
    expect(await kind("bank", -1305)).toBe("transfer")
    expect(await kind("card", 1305)).toBe("transfer")
    await revert("ps-e")
    expect(await kind("bank", -1305)).toBe("transfer")
    expect(((await body(req("/api/v1/transactions?month=2026-12"))) as { amount: number; provisional: boolean }[]).find(t => t.amount === 1305)?.provisional).toBe(true)
  })

  test("a notice another batch sent too survives its first batch, in every order", async () => {
    // Notice, the same notice again, then the statement; the first notice batch goes, then the statement.
    await notice("pn-f1", "2026-11-02", -1306, "暫記商店戊")
    await body(send({ batch: "pn-f2", transactions: [{ account: "card", date: "2026-11-02", amount: -1306, description: "暫記商店戊", external_id: "notice:pn-f1:0", provisional: true }] }))
    await statement("ps-f", [{ date: "2026-11-03", amount: -1306, description: "暫記商店戊" }])
    await revert("pn-f1")
    await revert("ps-f")
    expect((await rows("暫記商店戊")).map(r => r.provisional)).toEqual([true])
    await revert("pn-f2")
    expect(await rows("暫記商店戊")).toEqual([])
    // Statement first, the notice settled, then sent again by another batch.
    await statement("ps-g", [{ date: "2026-11-05", amount: -1307, description: "暫記商店己" }])
    await notice("pn-g1", "2026-11-05", -1307, "暫記商店己")
    await body(send({ batch: "pn-g2", transactions: [{ account: "card", date: "2026-11-05", amount: -1307, description: "暫記商店己", external_id: "notice:pn-g1:0", provisional: true }] }))
    await revert("pn-g1")
    await revert("ps-g")
    expect((await rows("暫記商店己")).map(r => r.provisional)).toEqual([true])
    await revert("pn-g2")
    expect(await rows("暫記商店己")).toEqual([])
    // Notice, statement, then the notice again.
    await notice("pn-h1", "2026-11-07", -1308, "暫記商店庚")
    await statement("ps-h", [{ date: "2026-11-07", amount: -1308, description: "暫記商店庚" }])
    await body(send({ batch: "pn-h2", transactions: [{ account: "card", date: "2026-11-07", amount: -1308, description: "暫記商店庚", external_id: "notice:pn-h1:0", provisional: true }] }))
    await revert("pn-h1")
    await revert("ps-h")
    expect((await rows("暫記商店庚")).map(r => r.provisional)).toEqual([true])
  })

  test("a notice sent again while settled survives when the statement goes first", async () => {
    // Notice, statement, the notice again; the statement goes, then the first notice batch.
    await notice("pn-j1", "2026-10-02", -1314, "暫記商店癸")
    await statement("ps-j", [{ date: "2026-10-02", amount: -1314, description: "暫記商店癸" }])
    await body(send({ batch: "pn-j2", transactions: [{ account: "card", date: "2026-10-02", amount: -1314, description: "暫記商店癸", external_id: "notice:pn-j1:0", provisional: true }] }))
    await revert("ps-j")
    await revert("pn-j1")
    expect((await rows("暫記商店癸")).map(r => r.provisional)).toEqual([true])
    // Statement, notice, the notice again; same order of reverts.
    await statement("ps-k", [{ date: "2026-10-04", amount: -1315, description: "暫記商店子" }])
    await notice("pn-k1", "2026-10-04", -1315, "暫記商店子")
    await body(send({ batch: "pn-k2", transactions: [{ account: "card", date: "2026-10-04", amount: -1315, description: "暫記商店子", external_id: "notice:pn-k1:0", provisional: true }] }))
    await revert("ps-k")
    await revert("pn-k1")
    expect((await rows("暫記商店子")).map(r => r.provisional)).toEqual([true])
    await revert("pn-k2")
    expect(await rows("暫記商店子")).toEqual([])
  })

  test("a notice row that comes back after its transfer partner went is no transfer", async () => {
    const card = async () => ((await body(req("/api/v1/transactions?month=2026-11"))) as { account_id: string; amount: number; kind: string }[]).find(t => t.account_id === "card" && t.amount === 1309)
    await send({ batch: "pt-bank", transactions: [{ account: "bank", date: "2026-11-15", amount: -1309, description: "行銀跨轉" }] })
    await notice("pt-n", "2026-11-15", 1309, "跨行轉入")
    await statement("pt-s", [{ date: "2026-11-16", amount: 1309, description: "跨行轉入" }])
    await revert("pt-bank")
    await revert("pt-s")
    expect(await card()).toMatchObject({ kind: "expense" })
  })

  test("a statement row does not take a notice dated after the statement's rows", async () => {
    await notice("pn-i", "2026-11-22", -1310, "暫記商店辛")
    expect(await statement("ps-i", [{ date: "2026-11-20", amount: -1310, description: "暫記商店辛" }])).toMatchObject({ replaced: 0 })
  })

  test("both sides of a transfer as notices, then each side's statement", async () => {
    await body(send({ batch: "pb-n", transactions: [
      { account: "bank", date: "2026-11-25", amount: -1311, description: "行銀跨轉", external_id: "notice:pb:0", provisional: true },
      { account: "card", date: "2026-11-25", amount: 1311, description: "跨行轉入", external_id: "notice:pb:1", provisional: true },
    ] }))
    expect(await body(send({ batch: "pb-s1", transactions: [{ account: "bank", date: "2026-11-25", amount: -1311, description: "行銀跨轉" }] }))).toMatchObject({ replaced: 1 })
    expect(await body(send({ batch: "pb-s2", transactions: [{ account: "card", date: "2026-11-26", amount: 1311, description: "跨行轉入" }] }))).toMatchObject({ replaced: 1 })
    const both = ((await body(req("/api/v1/transactions?month=2026-11"))) as { amount: number; kind: string; provisional: boolean }[]).filter(t => Math.abs(t.amount) === 1311)
    expect(both.map(t => [t.amount, t.kind, t.provisional]).sort()).toEqual([[-1311, "transfer", false], [1311, "transfer", false]])
  })

  test("one statement row stands for one notice, also within one payload", async () => {
    await notice("pm-a", "2026-11-27", -1312, "暫記商店壬")
    const sent = await body(send({ batch: "pm-b", transactions: [
      { account: "card", date: "2026-11-27", amount: -1312, description: "暫記商店壬" },
      { account: "card", date: "2026-11-27", amount: -1312, description: "暫記商店壬", external_id: "notice:pm-b:0", provisional: true },
    ] }))
    expect(sent.settled + sent.replaced).toBe(1)
    expect((await rows("暫記商店壬")).length).toBe(2)
  })

  test("a notice id and a statement id never mix", async () => {
    expect((await send({ transactions: [{ account: "card", date: "2026-11-28", amount: -1, description: "x", external_id: "plain", provisional: true }] })).status).toBe(422)
    expect((await send({ transactions: [{ account: "card", date: "2026-11-28", amount: -1, description: "x", external_id: "notice:x:0" }] })).status).toBe(422)
  })

  test("a transfer set by hand on a notice row stays when the row comes back", async () => {
    const card = async () => ((await body(req("/api/v1/transactions?month=2026-10"))) as { id: number; account_id: string; amount: number; kind: string }[]).find(t => t.account_id === "card" && t.amount === 1316)
    await send({ batch: "ph-bank", transactions: [{ account: "bank", date: "2026-10-10", amount: -1316, description: "行銀跨轉" }] })
    await notice("ph-n", "2026-10-10", 1316, "跨行轉入")
    const id = (await card())!.id
    await req(`/api/v1/transactions/${id}`, { method: "PATCH", body: JSON.stringify({ kind: "transfer" }) })
    await statement("ph-s", [{ date: "2026-10-11", amount: 1316, description: "跨行轉入" }])
    await revert("ph-bank")
    await revert("ph-s")
    expect(await card()).toMatchObject({ kind: "transfer" })
  })

  test("a notice row that comes back pairs again with a transfer still in place", async () => {
    const dec = async () => ((await body(req("/api/v1/transactions?month=2026-12"))) as { account_id: string; amount: number; kind: string }[]).filter(t => Math.abs(t.amount) === 1313).map(t => [t.account_id, t.kind]).sort()
    await send({ batch: "pr-bank", transactions: [{ account: "bank", date: "2026-12-21", amount: -1313, description: "行銀跨轉" }] })
    await statement("pr-s", [{ date: "2026-12-22", amount: 1313, description: "跨行轉入" }])
    await notice("pr-n", "2026-12-21", 1313, "跨行轉入")
    await revert("pr-s")
    expect(await dec()).toEqual([["bank", "transfer"], ["card", "transfer"]])
    // Taking back the bank side now unpairs the notice row.
    await revert("pr-bank")
    expect(await dec()).toEqual([["card", "expense"]])
  })

  test("as many notices settle as can pair, whatever the order (#42)", async () => {
    await notice("mx-a", "2026-06-07", -1320, "最大配對", 0)
    await notice("mx-a", "2026-06-10", -1320, "最大配對", 1)
    // Nearest first, the 10th would take the 10th and leave the 7th with nothing in reach.
    expect(await statement("mx-s", [
      { date: "2026-06-10", amount: -1320, description: "最大配對 甲" },
      { date: "2026-06-12", amount: -1320, description: "最大配對 乙" },
    ])).toMatchObject({ replaced: 2, unmatched: 0 })
    // The statement first, then both notices in one mail: the same 2 pairs.
    await statement("my-s", [
      { date: "2026-05-10", amount: -1321, description: "先對帳 甲" },
      { date: "2026-05-12", amount: -1321, description: "先對帳 乙" },
    ])
    expect(await body(send({ batch: "my-n", transactions: [
      { account: "card", date: "2026-05-10", amount: -1321, description: "先通知", external_id: "notice:my-n:0", provisional: true },
      { account: "card", date: "2026-05-07", amount: -1321, description: "先通知", external_id: "notice:my-n:1", provisional: true },
    ] }))).toMatchObject({ inserted: 0, settled: 2 })
  })

  test("a notice settled in its own payload leaves no id behind for a later row to take", async () => {
    const sent = await body(send({ batch: "ti-s", transactions: [
      { account: "card", date: "2025-03-10", amount: -1324, description: "同批對帳" },
      { account: "card", date: "2025-03-10", amount: -1324, description: "同批通知", external_id: "notice:ti-s:0", provisional: true },
    ] }))
    expect(sent).toMatchObject({ inserted: 1, settled: 1 })
    await statement("ti-x", [{ date: "2025-03-11", amount: -9, description: "之後的列" }])
    // Another batch sends the notice again, so it comes back when the first payload goes.
    await body(send({ batch: "ti-c", transactions: [{ account: "card", date: "2025-03-10", amount: -1324, description: "同批通知", external_id: "notice:ti-s:0", provisional: true }] }))
    expect((await req("/api/v1/batches/ti-s/revert", { method: "POST" })).status).toBe(200)
    expect((await rows("同批通知")).map(r => r.provisional)).toEqual([true])
    expect((await rows("之後的列")).length).toBe(1)
  })

  test("a notice after its statement settles, and the statement batch still reverts after a later row", async () => {
    await statement("hw-s", [{ date: "2025-06-10", amount: -1326, description: "先到的對帳" }])
    expect(await notice("hw-n", "2025-06-10", -1326, "後到的通知")).toMatchObject({ inserted: 0, settled: 1 })
    await statement("hw-x", [{ date: "2025-06-11", amount: -11, description: "再之後的列" }])
    expect((await req("/api/v1/batches/hw-s/revert", { method: "POST" })).status).toBe(200)
    expect((await rows("後到的通知")).map(r => r.provisional)).toEqual([true])
  })

  test("a notice a statement passed over stays open through other imports", async () => {
    await notice("po-n", "2026-04-22", -1322, "跳過的通知")
    expect(await statement("po-s", [{ date: "2026-04-20", amount: -1322, description: "跳過的通知" }])).toMatchObject({ replaced: 0 })
    await statement("po-x", [{ date: "2026-04-25", amount: -5, description: "無關的列" }])
    await notice("po-y", "2026-04-23", -6, "無關的通知")
    expect((await rows("跳過的通知")).map(r => r.provisional).sort()).toEqual([false, true])
  })

  test("unmatched notices count from the day after the previous closing", async () => {
    const period = (batch: string, p: string, closing: string, row: { date: string; amount: number; description: string }) =>
      body(send({ batch, statements: [{ account: "card", period: p, closing_date: closing, amount_due: 0 }], transactions: [{ account: "card", ...row }] }))
    await period("uw-1", "2026-02", "2026-02-20", { date: "2026-02-15", amount: -7, description: "結帳期一" })
    await notice("uw-n", "2026-02-25", -1323, "期間內沒對到")
    expect(await period("uw-2", "2026-03", "2026-03-20", { date: "2026-03-15", amount: -8, description: "結帳期二" })).toMatchObject({ unmatched: 1 })
  })

  test("a notice that comes back settles with another statement row in reach (#46)", async () => {
    await statement("rb-a", [{ date: "2025-06-02", amount: -1330, description: "回來配對 甲" }])
    await statement("rb-b", [{ date: "2025-06-03", amount: -1330, description: "回來配對 乙" }])
    await notice("rb-n", "2025-06-03", -1330, "回來的通知")
    // The notice settled with the same-day row; that statement goes, and the other row in reach takes the notice.
    expect(await revert("rb-b")).toMatchObject({ restored: 1, settled: 1 })
    expect(await rows("回來的通知")).toEqual([])
    expect((await body(req("/api/v1/transactions?month=2025-06")) as { amount: number }[]).filter(t => t.amount === -1330).length).toBe(1)
    // And when that one goes too, the notice is back for good.
    expect(await revert("rb-a")).toMatchObject({ restored: 1 })
    expect((await rows("回來的通知")).map(r => r.provisional)).toEqual([true])
  })

  test("a reverted notice frees its statement row for the next notice (#47)", async () => {
    await notice("fr-n", "2025-07-10", -1331, "撤回的通知")
    await statement("fr-s", [{ date: "2025-07-10", amount: -1331, description: "釋出的對帳列" }])
    await revert("fr-n")
    // The same notice sent again, now by another batch: it settles, it is no duplicate of a dead record.
    expect(await notice("fr-m", "2025-07-10", -1331, "撤回的通知")).toMatchObject({ settled: 1, duplicates: 0 })
    expect(await revert("fr-s")).toMatchObject({ restored: 1 })
    expect((await rows("撤回的通知")).map(r => r.provisional)).toEqual([true])
  })

  test("unmatched counts the previous statement's tail, and a statement with no rows counts too (#47)", async () => {
    const period = (batch: string, p: string, closing: string, rows: { date: string; amount: number; description: string }[]) =>
      body(send({ batch, statements: [{ account: "card", period: p, closing_date: closing, amount_due: 0 }], transactions: rows.map(r => ({ account: "card", ...r })) }))
    await period("tl-1", "2025-01", "2025-01-20", [{ date: "2025-01-10", amount: -12, description: "尾段一" }])
    // Dated in the first statement's last 5 days: not counted then.
    expect(await notice("tl-n", "2025-01-18", -1332, "尾段通知")).toMatchObject({ inserted: 1 })
    expect(await period("tl-2", "2025-02", "2025-02-20", [])).toMatchObject({ unmatched: 1 })
  })

  test("a payload with two periods of one account counts both (#47)", async () => {
    await notice("mp-n", "2024-11-05", -1333, "兩期通知")
    const r = await body(send({ batch: "mp-s", statements: [
      { account: "card", period: "2024-11", closing_date: "2024-11-20", amount_due: 0 },
      { account: "card", period: "2024-12", closing_date: "2024-12-20", amount_due: 0 },
    ], transactions: [{ account: "card", date: "2024-12-10", amount: -13, description: "第二期的列" }] }))
    expect(r.unmatched).toBe(1)
  })

  test("provisional must be a boolean", async () => {
    expect((await send({ transactions: [{ account: "card", date: "2026-12-20", amount: -1, description: "x", provisional: "yes" }] })).status).toBe(422)
  })
})
