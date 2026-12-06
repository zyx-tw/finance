// Bank notices (a card charge, a debit, a transfer) read from the mail's HTML.
// Each becomes a provisional row: it counts at once, and the bank's statement
// replaces it when it arrives. A notice whose shape is not exactly as expected
// gives null, never a guess.
import { createHash } from "node:crypto"

export type NoticeRow = {
  account: string
  date: string
  amount: number
  description: string
  external_id: string
}
export type Notice = { parser: string; rows: NoticeRow[] }

const ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
}
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) =>
    e[0] === "#"
      ? String.fromCodePoint(
          e[1] === "x" || e[1] === "X"
            ? parseInt(e.slice(2), 16)
            : Number(e.slice(1))
        )
      : (ENTITIES[e.toLowerCase()] ?? all)
  )

/**
 * The text of every table cell, in order, whitespace collapsed. An empty cell
 * stays an empty string, so a missing value never lets the next cell take its
 * place; text after the last cell (a footer, a greeting) is no cell.
 */
export function cellsOf(html: string): string[] {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>|<!--[\s\S]*?-->/gi, "")
    .split(/<\/t[dh]>/i)
    .slice(0, -1)
    .map((part) => {
      // A cell's own text is what follows its last opening <td> or <th>.
      const open = part.search(/<t[dh][\s>][^<]*(?:<(?!\/?t[dh][\s>])[^<]*)*$/i)
      const cell = open >= 0 ? part.slice(open) : part
      return decode(cell.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " "))
        .replace(/[\s\u3000\u00a0]+/g, " ")
        .trim()
    })
}

const money = (s: string | undefined) => {
  const m = /^(?:NT\$|NTD|交易金額：\s*NTD)?\s*(-?[\d,]+)(?:\.00)?\s*元?$/.exec(
    (s ?? "").trim()
  )
  return m ? Number(m[1].replace(/,/g, "")) : null
}
const isoDate = (s: string | undefined) => {
  const m = /^(\d{3,4})\/(\d\d)\/(\d\d)/.exec((s ?? "").trim())
  if (!m) return null
  const year = m[1].length === 3 ? Number(m[1]) + 1911 : Number(m[1])
  return `${year}-${m[2]}-${m[3]}`
}
/** The cell right after a label cell, or undefined when the label is not there exactly once. */
const after = (cells: string[], label: string) => {
  const at = cells.flatMap((c, i) => (c === label ? [i] : []))
  return at.length === 1 ? cells[at[0] + 1] : undefined
}
const id = (messageId: string, n: number) =>
  `notice:${createHash("sha256").update(messageId).digest("hex").slice(0, 24)}:${n}`

const AMOUNT_HEADERS = ["消費金額", "商店名稱", "消費類別", "備註"]

/** Cathay card: one or more authorizations, each "date, time, region ... NT$amount, merchant". */
function cathayCharges(cells: string[], messageId: string): Notice | null {
  const start = cells.findIndex((c) => /^卡號後4碼：/.test(c))
  if (start < 0) return null
  const rows: NoticeRow[] = []
  for (let i = start; i < cells.length - 1; i++) {
    if (
      !/^\d{4}\/\d\d\/\d\d$/.test(cells[i]) ||
      !/^\d\d:\d\d$/.test(cells[i + 1])
    )
      continue
    const date = isoDate(cells[i])
    // Date, time, region, the 4 amount headers, then the amount and the merchant: nothing else counts.
    const at = i + 7
    const amount =
      AMOUNT_HEADERS.every((h, k) => cells[i + 3 + k] === h) &&
      /^NT\$/.test(cells[at] ?? "")
        ? money(cells[at])
        : null
    // The bank names only merchants it has a contract with; for the others the cell is empty
    // and the row says so, with the bank's own category, rather than taking another cell.
    const merchant = cells[at + 1]
    const kind = cells[at + 2]
    if (
      !date ||
      amount === null ||
      amount <= 0 ||
      merchant === undefined ||
      merchant === "商店名稱"
    )
      return null
    rows.push({
      account: "cathay-card",
      date,
      amount: -amount,
      description: merchant || `國泰刷卡 ${kind || "未具名商店"}`.trim(),
      external_id: id(messageId, rows.length),
    })
    i = at
  }
  // One date per "授權日期" header, and nothing else.
  const headers = cells.filter((c) => c === "授權日期").length
  return rows.length && rows.length === headers
    ? { parser: "cathay-charge", rows }
    : null
}

/** Cathay card: a payment that reached the card. */
function cathayPayment(cells: string[], messageId: string): Notice | null {
  const date = isoDate(after(cells, "繳款日"))
  const amount = money(after(cells, "金額"))
  const how = after(cells, "繳款方式")
  if (
    !date ||
    amount === null ||
    amount <= 0 ||
    after(cells, "幣別") !== "新臺幣" ||
    !how
  )
    return null
  return {
    parser: "cathay-payment",
    rows: [
      {
        account: "cathay-card",
        date,
        amount,
        description: `${how}繳款`,
        external_id: id(messageId, 0),
      },
    ],
  }
}

/** Taishin Account Link: a wallet (JKOPay and others) debiting a Taishin account. */
function taishinLink(cells: string[], messageId: string): Notice | null {
  const date = isoDate(after(cells, "交易日期"))
  const amount = money(after(cells, "交易金額"))
  const partner = after(cells, "合作機構")
  const note = after(cells, "交易備註")
  const last4 = /\*+(\d{4})$/.exec(after(cells, "實體帳號") ?? "")?.[1]
  if (!date || amount === null || amount <= 0 || !partner || !note || !last4)
    return null
  // Only the notes this mail is known to carry; anything else (a failed refund) is no row.
  const sign = note === "扣款" ? -1 : note === "退款" || note === "退回" ? 1 : 0
  if (!sign) return null
  return {
    parser: "taishin-link",
    rows: [
      {
        account: `taishin-${last4}`,
        date,
        amount: sign * amount,
        description: `${partner}${sign < 0 ? "扣款" : "退款"}`,
        external_id: id(messageId, 0),
      },
    ],
  }
}

/** E.SUN daily: "you have N entries", each "帳務異動-轉入|轉出, account, date, amount". */
function esunDaily(
  cells: string[],
  text: string,
  messageId: string
): Notice | null {
  const count = Number(/您有\s*(\d+)\s*筆帳務通知/.exec(text)?.[1] ?? NaN)
  const rows: NoticeRow[] = []
  cells.forEach((c, i) => {
    const way = /^帳務異動-(轉入|轉出)$/.exec(c)?.[1]
    if (!way) return
    // The account cell must hold a masked account number: a blank one means the shape moved.
    if (!/^[\d*]{6,}$/.test(cells[i + 1] ?? "")) return
    const date = isoDate(cells[i + 2])
    const amount = money(cells[i + 3])
    if (!date || amount === null || amount <= 0) return
    rows.push({
      account: "esun",
      date,
      amount: way === "轉入" ? amount : -amount,
      description: `玉山帳務${way}`,
      external_id: id(messageId, rows.length),
    })
  })
  return rows.length &&
    rows.length === count &&
    cells.filter((c) => /^帳務異動-/.test(c)).length === count
    ? { parser: "esun-daily", rows }
    : null
}

/**
 * SinoPac DAWHO: an outgoing transfer that succeeded, and its fee. The payee is
 * often a person: their name stays out of the row, so it never reaches the model.
 */
function sinopacTransfer(cells: string[], messageId: string): Notice | null {
  // The status is the heading cell itself; the same words elsewhere (a footnote) do not count.
  if (!cells.some((c) => /^永豐DAWHO即時轉帳通知\s*[–-]\s*交易成功$/.test(c)))
    return null
  const date = isoDate(after(cells, "交易時間"))
  const amount = money(after(cells, "轉出金額"))
  const fee = money(after(cells, "手續費"))
  const to = after(cells, "收款對象")
  const currency = after(cells, "幣別")
  if (currency !== undefined && !/^(新臺幣|台幣|TWD)$/.test(currency))
    return null
  if (!date || amount === null || amount <= 0 || fee === null || fee < 0 || !to)
    return null
  const rows: NoticeRow[] = [
    {
      account: "sinopac",
      date,
      amount: -amount,
      description: "永豐轉出",
      external_id: id(messageId, 0),
    },
  ]
  if (fee > 0)
    rows.push({
      account: "sinopac",
      date,
      amount: -fee,
      description: "跨行轉帳手續費",
      external_id: id(messageId, 1),
    })
  return { parser: "sinopac-transfer", rows }
}

/** Which bank sends each kind of notice: a notice from another bank's domain is not read as this one. */
const FROM = {
  cathay: ["cathaybk.com.tw"],
  taishin: ["taishinbank.com.tw"],
  esun: ["esunbank.com"],
  sinopac: ["sinopac.com", "banksinopac.com.tw"],
}
const sentBy = (domain: string, bank: keyof typeof FROM) =>
  FROM[bank].some((d) => domain === d || domain.endsWith(`.${d}`))

/**
 * The rows of one notice, by the verified sender's domain and the subject;
 * null when it is not a known notice or its shape is off.
 */
export function parseNotice(
  domain: string,
  subject: string,
  html: string,
  messageId: string
): Notice | null {
  const cells = cellsOf(html)
  const text = decode(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<[^>]+>/g, " ")
  ).replace(/[\s\u3000\u00a0]+/g, " ")
  if (sentBy(domain, "cathay")) {
    if (/消費彙整通知/.test(subject)) return cathayCharges(cells, messageId)
    if (/繳款入帳彙整通知/.test(subject)) return cathayPayment(cells, messageId)
  }
  if (sentBy(domain, "taishin") && /Account Link交易扣款成功/.test(subject))
    return taishinLink(cells, messageId)
  if (sentBy(domain, "esun") && /每日帳務訊息通知/.test(subject))
    return esunDaily(cells, text, messageId)
  if (sentBy(domain, "sinopac") && /DAWHO交易即時訊息通知/.test(subject))
    return sinopacTransfer(cells, messageId)
  return null
}
