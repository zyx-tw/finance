// Bank mail, read from the local satchel archive, turned into what finance imports.
// Pure functions only: the runner that reads the archive and posts is mail-cli.ts.

/** The banks whose mail may become ledger rows. A sender must be one of these domains or below one. */
export const BANK_DOMAINS = [
  "cathaybk.com.tw",
  "esunbank.com",
  "taishinbank.com.tw",
  "sinopac.com",
  "banksinopac.com.tw",
  "taipeifubon.com.tw",
  "nextbank.com.tw",
  "sinotrade.com.tw",
]

export const isBank = (domain: string) =>
  BANK_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))

/**
 * Header lines in order, folded lines joined, names lower case. Only the
 * header block is read. A line that is not a header (a bare CR, a stray
 * character) makes the whole block unreadable: null, never a silently
 * shorter list.
 */
export function headers(raw: string): { name: string; value: string }[] | null {
  const end = raw.search(/\r?\n\r?\n/)
  const block = (end < 0 ? raw : raw.slice(0, end)).replace(/\r?\n[ \t]+/g, " ")
  const out: { name: string; value: string }[] = []
  for (const line of block.split(/\r?\n/)) {
    const m = /^([!-9;-~]+):[ \t]*([^\r\n\u2028\u2029]*)$/.exec(line)
    if (!m) return null
    out.push({ name: m[1].toLowerCase(), value: m[2].trim() })
  }
  return out
}

/**
 * RFC 8601 comments "(...)", nested ones too, and quoted strings out, so text
 * inside them cannot pose as a result. A parenthesis or quote left over means
 * the value does not parse: null.
 */
export function bare(value: string): string | null {
  let out = value.replace(/"(?:[^"\\]|\\.)*"/g, '""')
  for (let before = ""; before !== out;) {
    before = out
    out = out.replace(/\((?:[^()\\]|\\.)*\)/g, " ")
  }
  return /[()"]/.test(out.replace(/""/g, "")) ? null : out
}

/**
 * The domain of the one mailbox in a From header, or null when there is not
 * exactly one. The address in angle brackets counts, not the display name; a
 * quoted local part cannot lend its "@domain" to the result.
 */
export function fromDomain(from: string | undefined): string | null {
  if (!from) return null
  const plain = bare(from)
  // A comma outside quotes separates mailboxes: more than one is not a sender.
  if (plain === null || plain.includes(",")) return null
  const angled = plain.match(/<[^<>]*>/g) ?? []
  if (angled.length > 1) return null
  const spec = angled.length ? angled[0]!.slice(1, -1) : plain
  const m = /^\s*[^\s@<>"(),;:]+@([a-z0-9.-]+)\s*$/i.exec(spec)
  return m ? m[1].replace(/\.$/, "").toLowerCase() : null
}

export type Verdict =
  { ok: true; domain: string } | { ok: false; reason: string }

/**
 * Whether a copy fetched from the Outlook mailbox really came from a bank.
 * Microsoft puts its own Authentication-Results at the top when the mail
 * arrives; any such header lower down came with the mail and proves nothing.
 * Its DMARC result must pass for the very domain in From, and that domain must
 * be a bank's. A copy from any other mailbox is not trusted here.
 */
export function verifyOutlookCopy(raw: string): Verdict {
  const all = headers(raw)
  if (!all) return { ok: false, reason: "malformed" }
  const froms = all.filter((h) => h.name === "from")
  if (froms.length !== 1) return { ok: false, reason: "from" }
  const domain = fromDomain(froms[0].value)
  if (!domain) return { ok: false, reason: "from" }
  if (!isBank(domain)) return { ok: false, reason: "not-a-bank" }
  const found = all.find((h) => h.name === "authentication-results")
  const value = found && bare(found.value)
  if (found && value === null) return { ok: false, reason: "malformed" }
  const top = found && value != null ? { ...found, value } : undefined
  // The receiver's id is the header's first word, exactly; "mx.microsoft.com.other.test" is someone else.
  if (!top || !/^mx\.microsoft\.com(\s+\d+)?\s*;/i.test(top.value))
    return { ok: false, reason: "no-receiver-result" }
  // One result per header: a second dmarc= means the header is not one receiver's own.
  if ((top.value.match(/\bdmarc=/gi) ?? []).length !== 1)
    return { ok: false, reason: "dmarc" }
  const dmarc = /(?:^|;)\s*dmarc=(\w+)[^;]*?header\.from=([^\s;]+)/i.exec(
    top.value
  )
  if (!dmarc) return { ok: false, reason: "dmarc" }
  if (dmarc[2].toLowerCase() !== domain)
    return { ok: false, reason: "dmarc-domain" }
  const result = dmarc[1].toLowerCase()
  if (result === "bestguesspass") {
    // The bank publishes no DMARC policy, so Microsoft guessed. Then a valid DKIM signature
    // of the From domain itself, or of a bank domain it sits under, must vouch for the mail.
    const signer = /(?:^|;)\s*dkim=pass\b[^;]*?header\.d=([^\s;]+)/i
      .exec(top.value)?.[1]
      .toLowerCase()
    if (
      !signer ||
      !isBank(signer) ||
      !(domain === signer || domain.endsWith(`.${signer}`))
    )
      return { ok: false, reason: "dkim" }
  } else if (result !== "pass") return { ok: false, reason: "dmarc" }
  return { ok: true, domain }
}

export type Kind = "statement" | "notice" | "skip"

/**
 * What a bank mail is for the ledger: a statement (its PDF goes to
 * /api/v1/statements), a notice of one or more transactions (read later, in
 * stage 2), or nothing (sign-in alerts, announcements, offers).
 */
export function classify(subject: string, pdfs: number): Kind {
  if (pdfs > 0 && /對帳單|帳單/.test(subject)) return "statement"
  if (
    /消費彙整通知|交易扣款成功|交易即時訊息通知|每日帳務訊息通知|繳款入帳彙整通知/.test(
      subject
    )
  )
    return "notice"
  return "skip"
}
