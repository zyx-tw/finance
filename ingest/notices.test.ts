import { expect, test } from "bun:test"
import { cellsOf, parseNotice } from "./notices"

// Made-up notices: only the table shapes follow the banks' mail.
const table = (cells: string[]) =>
  `<html><body><p>hello</p><table><tr>${cells.map((c) => `<td><span>${c}</span></td>`).join("")}</tr></table></body></html>`
const CHARGE = [
  "卡別",
  "行動卡號後4碼",
  "授權日期",
  "授權時間",
  "消費地區",
  "正卡",
]
const AMOUNT = ["消費金額", "商店名稱", "消費類別", "備註"]

test("cells come out in order, entities decoded, scripts dropped", () => {
  expect(
    cellsOf(
      `<script>x</script><table><tr><td>A&amp;B</td><td>&nbsp;</td><th>C<br>D</th></tr></table>`
    )
  ).toEqual(["A&B", "C D"])
})

test("a card notice gives one row per authorization", () => {
  const html = table([
    "卡號後4碼： 1234",
    ...CHARGE,
    "2026/11/02",
    "12:30",
    "TW",
    ...AMOUNT,
    "NT$120",
    "測試咖啡店",
    "餐飲",
    ...CHARGE,
    "9999",
    "2026/11/03",
    "08:00",
    "US",
    ...AMOUNT,
    "NT$1,500",
    "TEST SHOP",
    "其他",
  ])
  const n = parseNotice("某銀行消費彙整通知（請勿直接回覆）", html, "<a@test>")!
  expect(n.parser).toBe("cathay-charge")
  expect(
    n.rows.map((r) => [r.account, r.date, r.amount, r.description])
  ).toEqual([
    ["cathay-card", "2026-11-02", -120, "測試咖啡店"],
    ["cathay-card", "2026-11-03", -1500, "TEST SHOP"],
  ])
  // The same mail gives the same ids; another mail gives others.
  expect(
    parseNotice("消費彙整通知", html, "<a@test>")!.rows[0].external_id
  ).toBe(n.rows[0].external_id)
  expect(
    parseNotice("消費彙整通知", html, "<b@test>")!.rows[0].external_id
  ).not.toBe(n.rows[0].external_id)
})

test("a card notice with a row it cannot read gives nothing", () => {
  expect(
    parseNotice(
      "消費彙整通知",
      table([
        "卡號後4碼： 1234",
        ...CHARGE,
        "2026/11/02",
        "12:30",
        "TW",
        ...AMOUNT,
        "USD 3",
        "X",
      ]),
      "<c@test>"
    )
  ).toBeNull()
})

test("a card payment is money in on the card, dated in the ROC year", () => {
  const n = parseNotice(
    "信用卡繳款入帳彙整通知",
    table([
      "繳款日",
      "115/11/20",
      "繳款方式",
      "App轉帳",
      "幣別",
      "新臺幣",
      "金額",
      "3,000",
    ]),
    "<d@test>"
  )!
  expect(n.rows).toEqual([
    expect.objectContaining({
      account: "cathay-card",
      date: "2026-11-20",
      amount: 3000,
      description: "App轉帳繳款",
    }),
  ])
  expect(
    parseNotice(
      "繳款入帳彙整通知",
      table([
        "繳款日",
        "115/11/20",
        "繳款方式",
        "x",
        "幣別",
        "美元",
        "金額",
        "3",
      ]),
      "<d@test>"
    )
  ).toBeNull()
})

test("a wallet debit leaves the Taishin account named by its last 4 digits", () => {
  const cells = [
    "交易日期",
    "2026/11/22 10:00:00",
    "合作機構",
    "測試支付",
    "實體帳號",
    "0000000***4321",
    "交易備註",
    "扣款",
    "交易金額",
    "NT$ 85",
  ]
  expect(
    parseNotice("Account Link交易扣款成功", table(cells), "<e@test>")!.rows
  ).toEqual([
    expect.objectContaining({
      account: "taishin-4321",
      date: "2026-11-22",
      amount: -85,
      description: "測試支付扣款",
    }),
  ])
  expect(
    parseNotice(
      "Account Link交易扣款成功",
      table(cells.map((c) => (c === "扣款" ? "其他" : c))),
      "<e@test>"
    )
  ).toBeNull()
})

test("an E.SUN daily notice must list as many entries as it says", () => {
  const entry = (way: string, amount: string) => [
    "帳務異動",
    `帳務異動-${way}`,
    "0000000***000",
    "2026/11/25",
    `交易金額：NTD ${amount}`,
    "00000000",
  ]
  const html = (n: number) =>
    `<p>謹通知 您有 ${n} 筆帳務通知</p>` +
    table([...entry("轉入", "1,000"), ...entry("轉出", "20")])
  expect(
    parseNotice("網路銀行每日帳務訊息通知", html(2), "<f@test>")!.rows.map(
      (r) => r.amount
    )
  ).toEqual([1000, -20])
  expect(
    parseNotice("網路銀行每日帳務訊息通知", html(3), "<f@test>")
  ).toBeNull()
})

test("a SinoPac transfer and its fee are two rows; a failed one is none", () => {
  const cells = [
    "交易時間",
    "2026/11/27 09:00:00",
    "收款對象",
    "測試銀行 000-0000-XXX",
    "轉出帳戶",
    "x",
    "轉出金額",
    "5000",
    "手續費",
    "15",
  ]
  const n = parseNotice(
    "DAWHO交易即時訊息通知--銀行交易",
    table(["永豐DAWHO即時轉帳通知 – 交易成功", ...cells]),
    "<g@test>"
  )!
  expect(n.rows.map((r) => [r.account, r.amount, r.description])).toEqual([
    ["sinopac", -5000, "永豐轉出"],
    ["sinopac", -15, "跨行轉帳手續費"],
  ])
  expect(
    parseNotice(
      "DAWHO交易即時訊息通知--銀行交易",
      table(["永豐DAWHO即時轉帳通知 – 交易失敗", ...cells]),
      "<g@test>"
    )
  ).toBeNull()
  // Success named only in a footnote is not success.
  expect(
    parseNotice(
      "DAWHO交易即時訊息通知--銀行交易",
      table([
        "永豐DAWHO即時轉帳通知 – 交易失敗",
        ...cells,
        "注意事項",
        "交易成功才會扣款",
      ]),
      "<g@test>"
    )
  ).toBeNull()
})

test("other mail is not a notice", () => {
  expect(
    parseNotice("行動銀行成功登入通知", table(["a"]), "<h@test>")
  ).toBeNull()
})
