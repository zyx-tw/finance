import { expect, test } from "bun:test"

// Reverts in any order leave the ledger a fresh import of the batches still in it would make.
import { Database } from "bun:sqlite"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createApp } from "./app"
import { loadConfig } from "./config"
import type { Gate } from "./gate"
const TOKEN = "t".repeat(40)
function ledger() {
  const dir = mkdtempSync(join(tmpdir(), "ord-")); mkdirSync(join(dir, "dist")); writeFileSync(join(dir, "dist/index.html"), "x")
  const gate = { start: () => new Response(null, { status: 302 }), callback: async () => { throw new Error("x") }, live: async () => false, clearState: "" } as unknown as Gate
  const app = createApp(loadConfig({ FINANCE_DATA: join(dir, "data"), FINANCE_DIST: join(dir, "dist"), FINANCE_ORIGIN: "http://f.test", FINANCE_TOKEN: TOKEN }), gate, undefined, () => "2026-07-20")
  const req = (p: string, init: RequestInit = {}) => { const h = new Headers(init.headers); h.set("host", "f.test"); h.set("authorization", `Bearer ${TOKEN}`); return app.fetch(new Request("http://f.test" + p, { ...init, headers: h }), "1.1.1.1").then(r => r.json()) }
  const send = (p: unknown) => req("/api/v1/import", { method: "POST", body: JSON.stringify(p) })
  const snap = () => { const db = new Database(join(dir, "data/finance.db"), { readonly: true }); const s = { tx: db.query("select external_id, date, amount, provisional, kind, category, category_source, batch from transactions order by external_id").all(), settled: db.query("select external_id, (select external_id from transactions t where t.id = official) as off, batch from settled order by external_id").all() }; db.close(); return s }
  const patch = (id: number, b: unknown) => req(`/api/v1/transactions/${id}`, { method: "PATCH", body: JSON.stringify(b) })
  const idOf = (ext: string) => { const db = new Database(join(dir, "data/finance.db"), { readonly: true }); const r = db.query("select id from transactions where external_id = ?").get(ext) as { id: number }; db.close(); return r.id }
  const idIn = (b: string) => { const db = new Database(join(dir, "data/finance.db"), { readonly: true }); const r = db.query("select id from transactions where batch = ?").get(b) as { id: number }; db.close(); return r.id }
  const noteOf = (ext: string) => { const db = new Database(join(dir, "data/finance.db"), { readonly: true }); const r = db.query("select note from transactions where external_id = ?").get(ext) as { note: string | null }; db.close(); return r.note }
  const tagOf = (ext: string) => { const db = new Database(join(dir, "data/finance.db"), { readonly: true }); const r = db.query("select tag, kind from transactions where external_id = ?").get(ext) as { tag: string | null; kind: string }; db.close(); return r }
  return { send, patch, idOf, idIn, noteOf, tagOf, revert: (b: string) => req(`/api/v1/batches/${b}/revert`, { method: "POST" }), snap, done: () => rmSync(dir, { recursive: true, force: true }) }
}
const B: Record<string, unknown> = {
  "a-1": { batch: "a-1", transactions: [{ account: "card", date: "2025-06-03", amount: -700, description: "店 通知", external_id: "notice:a:0", provisional: true }] },
  "b-1": { batch: "b-1", transactions: [{ account: "card", date: "2025-06-03", amount: -700, description: "店 本筆" }] },
  "c-1": { batch: "c-1", transactions: [{ account: "card", date: "2025-06-02", amount: -700, description: "店 前筆" }] },
}
const acct = { accounts: [{ id: "card", name: "Card", kind: "card" }] }
async function fresh(live: string[]) { const l = ledger(); await l.send(acct); for (const b of live) await l.send(B[b]); const s = l.snap(); l.done(); return s }
for (const order of [["a-1", "b-1", "c-1"], ["b-1", "a-1", "c-1"], ["c-1", "b-1", "a-1"], ["b-1", "c-1", "a-1"]]) {
  test(`import a,b,c then revert ${order.join(",")}`, async () => {
    const l = ledger(); await l.send(acct); for (const b of ["a-1", "b-1", "c-1"]) await l.send(B[b])
    let live = ["a-1", "b-1", "c-1"]
    for (const r of order) {
      await l.revert(r); live = live.filter(x => x !== r)
      expect({ after: r, ...l.snap() }).toEqual({ after: r, ...(await fresh(live)) })
    }
    l.done()
  })
}

test("a notice an earlier statement passed over stays open when the later statement goes", async () => {
  const l = ledger()
  await l.send(acct)
  await l.send({ batch: "n-1", transactions: [{ account: "card", date: "2025-06-04", amount: -500, description: "咖啡 通知", external_id: "notice:n:0", provisional: true }] })
  await l.send({ batch: "p-1", transactions: [{ account: "card", date: "2025-06-02", amount: -500, description: "咖啡 前一筆" }] })
  const before = l.snap()
  await l.send({ batch: "x-1", transactions: [{ account: "card", date: "2025-06-04", amount: -500, description: "咖啡 本筆" }] })
  await l.revert("x-1")
  expect(l.snap()).toEqual(before)
  l.done()
})

test("a category set by hand on a notice leaves the statement row when the notice batch goes", async () => {
  const l = ledger()
  await l.send(acct)
  await l.send({ batch: "n-1", transactions: [{ account: "card", date: "2025-06-03", amount: -300, description: "店 通知", external_id: "notice:n:0", provisional: true }] })
  await l.patch(l.idOf("notice:n:0"), { category: "Groceries" })
  const s1 = { batch: "s-1", transactions: [{ account: "card", date: "2025-06-03", amount: -300, description: "店 本筆", external_id: "s:0" }] }
  await l.send(s1)
  expect(l.snap().tx[0]).toMatchObject({ category: "Groceries", category_source: "user" })
  await l.revert("n-1")
  const only = ledger()
  await only.send(acct)
  await only.send(s1)
  expect(l.snap()).toEqual(only.snap())
  only.done()
  l.done()
})

const tx = (b: string, rows: { date: string; amount: number; description: string; notice?: boolean }[]) => ({
  batch: b,
  transactions: rows.map((r, i) => ({ account: "card", date: r.date, amount: r.amount, description: r.description, ...(r.notice ? { external_id: `notice:${b}:${i}`, provisional: true } : {}) })),
})
const C: Record<string, unknown> = {
  "sa": tx("sa", [{ date: "2025-07-01", amount: -400, description: "店 甲" }]),
  "sb": tx("sb", [{ date: "2025-07-01", amount: -400, description: "店 乙" }]),
  "n1": tx("n1", [{ date: "2025-07-01", amount: -400, description: "店 通知一", notice: true }]),
  "n2": tx("n2", [{ date: "2025-07-01", amount: -400, description: "店 通知二", notice: true }]),
}
async function only(live: string[]) {
  const l = ledger()
  await l.send(acct)
  for (const b of live) await l.send(C[b])
  const s = l.snap()
  l.done()
  return s
}
for (const order of [["sa", "n2"], ["n2", "sa"]]) {
  test(`a statement row a reverted notice held takes an open notice: revert ${order.join(",")}`, async () => {
    const l = ledger()
    await l.send(acct)
    for (const b of ["sa", "sb", "n1", "n2"]) await l.send(C[b])
    for (const r of order) await l.revert(r)
    expect(l.snap()).toEqual(await only(["sb", "n1"]))
    l.done()
  })
}

test("a category set by hand on the statement row is kept when a notice settles with it", async () => {
  const l = ledger()
  await l.send(acct)
  await l.send(tx("n", [{ date: "2025-08-03", amount: -250, description: "店 通知", notice: true }]))
  await l.patch(l.idOf("notice:n:0"), { category: "Health" })
  await l.send(tx("a", [{ date: "2025-08-03", amount: -250, description: "店 甲" }]))
  await l.send(tx("b", [{ date: "2025-08-04", amount: -250, description: "店 乙" }]))
  const rowB = () => l.snap().tx.find(t => (t as { batch: string }).batch === "b")
  // Statement b came after the notice settled, so its row stands alone; set it by hand.
  await l.patch(l.idIn("b"), { category: "Food" })
  await l.revert("a")
  expect(rowB()).toMatchObject({ category: "Food", category_source: "user" })
  await l.revert("n")
  expect(rowB()).toMatchObject({ category: "Food", category_source: "user" })
  l.done()
})

test("the first statement closing at a month's end reaches back to the 1st", async () => {
  const l = ledger()
  await l.send(acct)
  await l.send(tx("n", [{ date: "2025-03-01", amount: -90, description: "月初通知", notice: true }]))
  const r = (await l.send({ batch: "s", statements: [{ account: "card", period: "2025-03", closing_date: "2025-03-31", amount_due: 0 }], transactions: [] })) as { unmatched: number }
  expect(r.unmatched).toBe(1)
  l.done()
})

test("a notice another batch sent too keeps its category on the statement row when the first batch goes", async () => {
  const l = ledger()
  await l.send(acct)
  const n = (b: string) => ({ batch: b, transactions: [{ account: "card", date: "2025-09-03", amount: -300, description: "店 通知", external_id: "notice:x:0", provisional: true }] })
  await l.send(n("n1"))
  await l.patch(l.idOf("notice:x:0"), { category: "Groceries" })
  await l.send({ batch: "s1", transactions: [{ account: "card", date: "2025-09-03", amount: -300, description: "店 本筆", external_id: "s:0" }] })
  await l.send(n("n2"))
  await l.revert("n1")
  expect(l.snap().tx.find(t => (t as { batch: string }).batch === "s1")).toMatchObject({ category: "Groceries", category_source: "user" })
  l.done()
})

test("a note copied from a notice onto the statement row leaves with the notice batch", async () => {
  const l = ledger()
  await l.send(acct)
  await l.send({ batch: "n-1", transactions: [{ account: "card", date: "2025-06-03", amount: -300, description: "店 通知", external_id: "notice:n:0", provisional: true }] })
  await l.patch(l.idOf("notice:n:0"), { note: "午餐" })
  await l.send({ batch: "s-1", transactions: [{ account: "card", date: "2025-06-03", amount: -300, description: "店 本筆", external_id: "s:0" }] })
  expect(l.noteOf("s:0")).toBe("午餐")
  await l.revert("n-1")
  expect(l.noteOf("s:0")).toBeNull()
  l.done()
})

test("a tag copied from a notice onto the statement row leaves with the notice batch", async () => {
  const l = ledger()
  await l.send({ accounts: [{ id: "bank", name: "Bank", kind: "deposit" }] })
  await l.send({ batch: "n-1", transactions: [{ account: "bank", date: "2025-06-03", amount: 300, description: "學校 通知", external_id: "notice:n:0", provisional: true }] })
  await l.patch(l.idOf("notice:n:0"), { tag: "reimbursement" })
  await l.send({ batch: "s-1", transactions: [{ account: "bank", date: "2025-06-03", amount: 300, description: "學校 本筆", external_id: "s:0" }] })
  expect(l.tagOf("s:0")).toEqual({ tag: "reimbursement", kind: "transfer" })
  await l.revert("n-1")
  expect(l.tagOf("s:0").tag).toBeNull()
  l.done()
})

test("a note edited by hand on the statement row stays when the notice batch goes", async () => {
  const l = ledger()
  await l.send(acct)
  await l.send({ batch: "n-1", transactions: [{ account: "card", date: "2025-06-03", amount: -300, description: "店 通知", external_id: "notice:n:0", provisional: true }] })
  await l.patch(l.idOf("notice:n:0"), { note: "午餐" })
  await l.send({ batch: "s-1", transactions: [{ account: "card", date: "2025-06-03", amount: -300, description: "店 本筆", external_id: "s:0" }] })
  await l.patch(l.idOf("s:0"), { note: "晚餐" })
  await l.revert("n-1")
  expect(l.noteOf("s:0")).toBe("晚餐")
  l.done()
})

test("a statement row with its own note keeps it when a notice settles with it", async () => {
  const l = ledger()
  await l.send(acct)
  await l.send({ batch: "s-1", transactions: [{ account: "card", date: "2025-06-03", amount: -300, description: "店 本筆", external_id: "s:0" }] })
  await l.patch(l.idOf("s:0"), { note: "晚餐" })
  await l.send({ batch: "n-1", transactions: [{ account: "card", date: "2025-06-03", amount: -300, description: "店 通知", external_id: "notice:n:0", provisional: true }] })
  expect(l.noteOf("s:0")).toBe("晚餐")
  l.done()
})
