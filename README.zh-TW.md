<!-- 翻譯自 README.md(2026-12-11 版)。只翻 "For AI agents" 以上的章節，英文版更新時一起改。 -->

<div align="center">

<h1>finance</h1>

<p><strong>讀銀行對帳單、找出固定支出的個人帳本。</strong></p>

[![CI](https://img.shields.io/github/actions/workflow/status/zyx-tw/finance/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/zyx-tw/finance/actions)
[![License](https://img.shields.io/github/license/zyx-tw/finance?style=flat-square)](LICENSE)

[English](README.md) | **繁體中文** | [简体中文](README.zh-CN.md)

</div>

你把對帳單送進來。它顯示你的淨資產、每個月的錢花到哪、付了哪些訂閱，以及每張卡何時要繳。agent 透過 MCP 讀同樣的數字。

## 功能

- **用 API 匯入**：一次呼叫就送進帳戶、餘額、信用卡帳單與交易。送兩次不會改變任何東西。
- **對帳單解析器**：國泰與台新信用卡；台新、玉山、永豐、富邦與將來銀行存款；富邦就學貸款；永豐金證券持股。每個解析器都會用對帳單自己的總額核對明細。
- **固定支出**：依商家、每月日期與金額找出訂閱，並給出下一次的日期。
- **信用卡週期**：結帳日、繳款截止日、你通常繳款的日子，以及下一次截止日。
- **轉帳**：從一個帳戶轉到另一個帳戶的錢只算一次，不算支出。
- **不用審核**：每筆一匯入就計入。轉到別人帳戶的錢算支出，無法歸類的依正負算收入或其他。內建規則與 Claude 會給分類或標成轉帳，改一筆，同商家的其他筆也會跟著改。Claude 只看到商家名稱、一段描述、錢是進是出與帳戶種類，帳號、日期與金額都會先去掉。
- **批次**：每次匯入是一個批次，一次呼叫就能整批撤回：它的明細會移除，它改過的餘額、帳單與轉帳會恢復原狀。
- **銀行信件**：在 kilo 上，每次 satchel 同步後，一個程式從本機信件庫讀銀行信，送出對帳單 PDF。它只信任收信時通過 Microsoft 檢查的信。
- **暫記明細**：銀行的消費或轉帳通知會立刻計入，在 app 裡標為暫記。對帳單上 3 天內同帳戶同金額的明細會取代它。對帳單沒涵蓋的通知會保留並計入。
- **MCP**：`/mcp` 提供 9 個工具，讓 agent 讀帳本、匯入，以及撤回匯入。

## 快速開始

```sh
bun install
bun run build
FINANCE_TOKEN=$(openssl rand -hex 32) bun run start
```

## 使用方式

把對帳單 PDF 轉成文字，再送出：

```sh
qpdf --password-file=<(pbpaste) --decrypt statement.pdf plain.pdf
pdftotext -layout plain.pdf statement.txt
FINANCE_TOKEN=<token> bun ingest/cli.ts --post https://finance.zyx.tw statement.txt
```

CLI 每個檔案印一行：解析器、明細筆數，以及總額是否相符。總額不符的對帳單不會送出。

其他來源把 JSON 送到 `/api/v1/import`：

```json
{
  "source": "my-bank-2026-10",
  "accounts": [{ "id": "my-bank", "name": "My bank", "kind": "deposit" }],
  "balances": [{ "account": "my-bank", "date": "2026-10-31", "amount": 52000 }],
  "transactions": [{ "account": "my-bank", "date": "2026-10-05", "amount": -1200, "description": "Rent" }]
}
```

負數代表錢離開帳戶。信用卡的欠款是負的餘額。日期格式是 `YYYY-MM-DD`。加上 `"batch": "<name>"` 可以為這次匯入命名。沒加時由伺服器命名，每次回應都會附上名稱。

暫記明細如何與對帳單配對、撤回時怎麼恢復，完整規則在[英文版的 Usage](README.md#usage)。

### 銀行信件

`ingest/mail-cli.ts` 在每次 satchel 同步後於 kilo 上執行，從不連線到郵件伺服器：

```sh
deploy/kilo/install.sh                                   # checkout, unit, drop-in after satchel-sync
bun ingest/mail-cli.ts --since 2026-09-01 --dry-run      # counts only, posts nothing
```

只有 Microsoft 在信件最上方的檢查結果，對銀行的寄件網域通過 DMARC 時，它才信任這封 Outlook 信。台新沒有發布 DMARC 紀錄，所以另有例外規則，見英文版。對帳單 PDF 送到 `/api/v1/statements`，通知變成暫記明細送到 `/api/v1/import`。每次執行用一個名為 `mail-<time>` 的批次。無法匯入的信，與對帳單沒配對到的通知，會以數量回報給 home 對話，細節寫在 `~/.local/state/finance-mail/failures.log`。

## API

每個路由都接受 `Authorization: Bearer <FINANCE_TOKEN>` 或已登入的瀏覽器 session。路由清單在[英文版的 API](README.md#api)。

## 設定

| 參數 | 作用 | 預設 |
|------|------|------|
| `FINANCE_ORIGIN` | app 的 origin，也是登入 token 的 audience | `http://localhost:8080` |
| `FINANCE_TOKEN` | 匯入程式與 MCP 用的 bearer token，32 字元以上 | 關 |
| `FINANCE_ANTHROPIC_KEY` | 幫明細分類用的 Anthropic API key | 關 |
| `FINANCE_PDF_PASSWORD` | 銀行對帳單 PDF 的密碼。主機需要 `qpdf` 與 `pdftotext`(poppler-utils) | 無 |
| `FINANCE_AUTH_ORIGIN` | 登入的位置 | `https://auth.zyx.tw` |
| `FINANCE_DATA` | 資料庫所在的資料夾 | `./data` |
| `FINANCE_DIST` | 建好的網頁 app | `./dist` |
| `FINANCE_PORT` | 監聽的 port | `8080` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP/HTTP JSON log 的去處 | 關 |

## 運作方式

```mermaid
flowchart LR
  M[Statement mail] --> P[Parser] -->|POST /api/v1/import| S[Bun server]
  B[Browser] -->|session| S
  A[Agent] -->|/mcp| S
  S --> D[(SQLite)]
```

合併到 `main` 就會自動部署：pull request 建好 bundle(`deploy/release.Dockerfile`)，land 把它送到 finance CT，由 carrel-deployd 執行 `deploy/carrel-start.sh`。

## 其他

給 AI agent 的結構化資訊與開發說明在[英文版](README.md#for-ai-agents)。

## 授權

[MIT](LICENSE)
