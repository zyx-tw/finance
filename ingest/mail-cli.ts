// Runs on kilo after each satchel sync: bank mail from the local archive into finance.
//
//   bun ingest/mail-cli.ts [--since YYYY-MM-DD] [--dry-run] [--url URL] [--no-notify]
//
// It never talks to a mail server: satchel's archive is the only source. Every
// post in one run carries one batch name, so POST /api/v1/batches/<name>/revert
// takes the whole run back. Failures go to the home conversation as counts; the
// details stay in a private local log. Amounts, names and account numbers are
// never printed.
import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import { connect } from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"
import PostalMime from "postal-mime"
import { classify, fromDomain, isBank, verifyOutlookCopy } from "./mail"

type Found = { id: string; date: string; from_addr: string; subject: string }
type Copy = { account: string; folder: string; sha: string }
type Entry = {
  status: "done" | "failed" | "retry"
  kind: string
  reason?: string
  attempts: number
  at: string
  told?: boolean
}
type State = { messages: Record<string, Entry> }

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const option = (name: string) =>
  ((i) => (i >= 0 ? args[i + 1] : undefined))(args.indexOf(name))

const STATE_DIR =
  process.env.FINANCE_MAIL_STATE ?? join(homedir(), ".local/state/finance-mail")
const STATE = join(STATE_DIR, "state.json")
const FAILURES = join(STATE_DIR, "failures.log")
const SOCKET = process.env.KILO_SOCKET ?? "/run/kilo/kilo.sock"
const URL_BASE = (
  option("--url") ??
  process.env.FINANCE_URL ??
  "https://finance.zyx.tw"
).replace(/\/$/, "")
const DRY = flag("--dry-run")
const TRIES = 3

mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
chmodSync(STATE_DIR, 0o700)
const state: State = existsSync(STATE)
  ? JSON.parse(readFileSync(STATE, "utf8"))
  : { messages: {} }
const save = () => {
  if (DRY) return
  writeFileSync(`${STATE}.tmp`, JSON.stringify(state), { mode: 0o600 })
  renameSync(`${STATE}.tmp`, STATE)
}
/** A line for the private log: which mail and why, never its contents. */
const note = (id: string, kind: string, reason: string) => {
  if (!DRY)
    appendFileSync(
      FAILURES,
      `${new Date().toISOString()}\t${kind}\t${reason}\t${id}\n`,
      { mode: 0o600 }
    )
}

const satchel = (...argv: string[]) =>
  execFileSync("satchel", argv, { maxBuffer: 256 * 1024 * 1024 })
const token = () =>
  process.env.FINANCE_TOKEN ??
  execFileSync("kilo-secrets", ["get", "finance-token"], {
    encoding: "utf8",
  }).trim()

const since =
  option("--since") ??
  new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10)
const found = (
  JSON.parse(
    satchel("find", "--since", since, "-n", "100000", "--json").toString()
  ) as Found[]
).filter((m) => isBank(fromDomain(m.from_addr) ?? ""))

const now = new Date()
const batch = `mail-${now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}`
const reasons: Record<string, number> = {}
const count = {
  bank: found.length,
  statements: 0,
  pdfs: 0,
  inserted: 0,
  duplicates: 0,
  skipped: 0,
  waiting: 0,
  failed: 0,
  retry: 0,
}

async function post(pdf: Uint8Array) {
  const res = await fetch(`${URL_BASE}/api/v1/statements?batch=${batch}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token()}`,
      "content-type": "application/pdf",
    },
    body: pdf,
    signal: AbortSignal.timeout(180_000),
  }).catch(() => null)
  const body = res
    ? ((await res.json().catch(() => ({}))) as {
        inserted?: number
        duplicates?: number
        error?: string
      })
    : {}
  return { status: res?.status ?? 0, ...body }
}

for (const m of found) {
  const seen = state.messages[m.id]
  if (seen?.status === "done" || seen?.status === "failed") continue
  const attempts = (seen?.attempts ?? 0) + 1
  const mark = (status: Entry["status"], kind: string, reason?: string) => {
    state.messages[m.id] = {
      status: status === "retry" && attempts >= TRIES ? "failed" : status,
      kind,
      reason,
      attempts,
      at: now.toISOString(),
    }
    if (state.messages[m.id].status === "failed") {
      count.failed++
      const key = `${kind} ${(reason ?? "").split(":").slice(0, 2).join(":")}`
      reasons[key] = (reasons[key] ?? 0) + 1
      note(m.id, kind, reason ?? "")
    }
    if (status === "retry" && attempts < TRIES) count.retry++
  }

  const copies = JSON.parse(
    satchel("where", m.id, "--json").toString()
  ) as Copy[]
  const outlook = copies.filter((c) => c.account === "outlook")
  // Read the copies the bank sent to Outlook: only those carry Microsoft's own check of the sender.
  let raw: string | null = null
  let reason = "no-outlook-copy"
  for (const c of outlook) {
    const text = satchel("show", c.sha).toString("latin1")
    const verdict = verifyOutlookCopy(text)
    if (verdict.ok) {
      raw = text
      break
    }
    reason = verdict.reason
  }
  const subject = m.subject ?? ""
  const pdfsOf = async (text: string) =>
    (await PostalMime.parse(Buffer.from(text, "latin1"))).attachments.filter(
      (a) =>
        a.mimeType === "application/pdf" || /\.pdf$/i.test(a.filename ?? "")
    )
  if (!raw) {
    // Mail that would not become a row is not worth a report.
    const firstCopy = copies[0]
      ? satchel("show", copies[0].sha).toString("latin1")
      : ""
    const kind = classify(
      subject,
      firstCopy ? (await pdfsOf(firstCopy)).length : 0
    )
    if (kind === "skip") {
      count.skipped++
      state.messages[m.id] = {
        status: "done",
        kind,
        attempts,
        at: now.toISOString(),
      }
      continue
    }
    // Outlook's copy can reach the archive a sync after the copy it forwarded elsewhere: wait for it before giving up.
    mark(reason === "no-outlook-copy" ? "retry" : "failed", kind, `unverified:${reason}`)
    continue
  }
  const pdfs = await pdfsOf(raw)
  const kind = classify(subject, pdfs.length)
  if (kind === "skip") {
    count.skipped++
    state.messages[m.id] = {
      status: "done",
      kind,
      attempts,
      at: now.toISOString(),
    }
    continue
  }
  if (kind === "notice") {
    // Stage 2 reads notices; until then they wait, unmarked.
    count.waiting++
    continue
  }
  count.statements++
  if (DRY) {
    count.pdfs += pdfs.length
    continue
  }
  let worst: { status: Entry["status"]; reason?: string } = { status: "done" }
  for (const pdf of pdfs) {
    count.pdfs++
    const result = await post(new Uint8Array(pdf.content as ArrayBuffer))
    if (result.status === 200) {
      count.inserted += result.inserted ?? 0
      count.duplicates += result.duplicates ?? 0
    } else if (
      result.status === 0 ||
      result.status >= 500 ||
      result.status === 429
    ) {
      worst = { status: "retry", reason: `http-${result.status}` }
    } else if (worst.status === "done") {
      // 4xx: no parser knows it, the totals differ, or the password is wrong. Sending it again will not help.
      worst = {
        status: "failed",
        reason: `http-${result.status}:${result.error ?? ""}`.slice(0, 120),
      }
    }
  }
  mark(worst.status, kind, worst.reason)
  save()
}
save()

/** Tells home what failed, once per mail; mail not told yet is told on the next run. */
async function tell() {
  const untold = Object.entries(state.messages).filter(
    ([, e]) => e.status === "failed" && !e.told
  )
  if (!untold.length || DRY || flag("--no-notify")) return
  const by = new Map<string, number>()
  for (const [, e] of untold) {
    const key = `${e.kind} ${(e.reason ?? "").split(":")[0]}`
    by.set(key, (by.get(key) ?? 0) + 1)
  }
  const text = [
    `finance-mail：${untold.length} 封銀行信沒有記進帳本。`,
    ...[...by].map(([k, n]) => `- ${k}：${n} 封`),
    `明細在 kilo ${FAILURES}(本機，0600)。`,
  ].join("\n")
  const ok = await new Promise<boolean>((resolve) => {
    const socket = connect(SOCKET)
    let data = ""
    socket.setTimeout(30_000, () => (socket.destroy(), resolve(false)))
    socket.on("error", () => resolve(false))
    socket.on("connect", () =>
      socket.write(
        `${JSON.stringify({ notify_home: text, from: "finance" })}\n`
      )
    )
    socket.on("data", (chunk) => {
      data += chunk
      if (data.includes("\n")) {
        socket.end()
        resolve(JSON.parse(data.split("\n")[0]).ok === true)
      }
    })
  })
  if (!ok) return
  for (const [, e] of untold) e.told = true
  save()
}
await tell()

console.log(
  JSON.stringify({ event: "mail.run", batch, dry: DRY, ...count, reasons })
)
