<!-- 翻译自 README.md(2026-12-11 版)。只翻 "For AI agents" 以上的章节，英文版更新时一起改。 -->

<div align="center">

<h1>finance</h1>

<p><strong>读银行对帐单、找出固定支出的个人帐本。</strong></p>

[![CI](https://img.shields.io/github/actions/workflow/status/zyx-tw/finance/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/zyx-tw/finance/actions)
[![License](https://img.shields.io/github/license/zyx-tw/finance?style=flat-square)](LICENSE)

[English](README.md) | [繁體中文](README.zh-TW.md) | **简体中文**

</div>

你把对帐单送进来。它显示你的净资产、每个月的钱花到哪、付了哪些订阅，以及每张卡何时要缴。agent 透过 MCP 读同样的数字。

## 功能

- **用 API 导入**：一次调用就送进帐户、余额、信用卡帐单与交易。送两次不会改变任何东西。
- **对帐单解析器**：国泰与台新信用卡；台新、玉山、永丰、富邦与将来银行存款；富邦就学贷款；永丰金证券持股。每个解析器都会用对帐单自己的总额核对明细。
- **固定支出**：依商家、每月日期与金额找出订阅，并给出下一次的日期。
- **信用卡周期**：结帐日、缴款截止日、你通常缴款的日子，以及下一次截止日。
- **转帐**：从一个帐户转到另一个帐户的钱只算一次，不算支出。
- **不用审核**：每笔一导入就计入。转到别人帐户的钱算支出，无法归类的依正负算收入或其他。内置规则与 Claude 会给分类或标成转帐，改一笔，同商家的其他笔也会跟着改。Claude 只看到商家名称、一段描述、钱是进是出与帐户种类，帐号、日期与金额都会先去掉。
- **批量**：每次导入是一个批量，一次调用就能整批撤回：它的明细会移除，它改过的余额、帐单与转帐会恢复原状。
- **银行信件**：在 kilo 上，每次 satchel 同步后，一个程序从本机信件库读银行信，送出对帐单 PDF。它只信任收信时通过 Microsoft 检查的信。
- **暂记明细**：银行的消费或转帐通知会立刻计入，在 app 里标为暂记。对帐单上 3 天内同帐户同金额的明细会取代它。对帐单没涵盖的通知会保留并计入。
- **MCP**：`/mcp` 提供 9 个工具，让 agent 读帐本、导入，以及撤回导入。

## 快速开始

```sh
bun install
bun run build
FINANCE_TOKEN=$(openssl rand -hex 32) bun run start
```

## 使用方式

把对帐单 PDF 转成文字，再送出：

```sh
qpdf --password-file=<(pbpaste) --decrypt statement.pdf plain.pdf
pdftotext -layout plain.pdf statement.txt
FINANCE_TOKEN=<token> bun ingest/cli.ts --post https://finance.zyx.tw statement.txt
```

CLI 每个文件印一行：解析器、明细笔数，以及总额是否相符。总额不符的对帐单不会送出。

其他来源把 JSON 送到 `/api/v1/import`：

```json
{
  "source": "my-bank-2026-10",
  "accounts": [{ "id": "my-bank", "name": "My bank", "kind": "deposit" }],
  "balances": [{ "account": "my-bank", "date": "2026-10-31", "amount": 52000 }],
  "transactions": [{ "account": "my-bank", "date": "2026-10-05", "amount": -1200, "description": "Rent" }]
}
```

负数代表钱离开帐户。信用卡的欠款是负的余额。日期格式是 `YYYY-MM-DD`。加上 `"batch": "<name>"` 可以为这次导入命名。没加时由服务器命名，每次回应都会附上名称。

暂记明细如何与对帐单配对、撤回时怎么恢复，完整规则在[英文版的 Usage](README.md#usage)。

### 银行信件

`ingest/mail-cli.ts` 在每次 satchel 同步后于 kilo 上运行，从不连接到邮件服务器：

```sh
deploy/kilo/install.sh                                   # checkout, unit, drop-in after satchel-sync
bun ingest/mail-cli.ts --since 2026-09-01 --dry-run      # counts only, posts nothing
```

只有 Microsoft 在信件最上方的检查结果，对银行的寄件网域通过 DMARC 时，它才信任这封 Outlook 信。台新没有发布 DMARC 纪录，所以另有例外规则，见英文版。对帐单 PDF 送到 `/api/v1/statements`，通知变成暂记明细送到 `/api/v1/import`。每次运行用一个名为 `mail-<time>` 的批量。无法导入的信，与对帐单没配对到的通知，会以数量回报给 home 对话，细节写在 `~/.local/state/finance-mail/failures.log`。

## API

每个路由都接受 `Authorization: Bearer <FINANCE_TOKEN>` 或已登录的浏览器 session。路由清单在[英文版的 API](README.md#api)。

## 设置

| 参数 | 作用 | 预设 |
|------|------|------|
| `FINANCE_ORIGIN` | app 的 origin，也是登录 token 的 audience | `http://localhost:8080` |
| `FINANCE_TOKEN` | 导入程序与 MCP 用的 bearer token，32 字符以上 | 关 |
| `FINANCE_ANTHROPIC_KEY` | 帮明细分类用的 Anthropic API key | 关 |
| `FINANCE_PDF_PASSWORD` | 银行对帐单 PDF 的密码。主机需要 `qpdf` 与 `pdftotext`(poppler-utils) | 无 |
| `FINANCE_AUTH_ORIGIN` | 登录的位置 | `https://auth.zyx.tw` |
| `FINANCE_DATA` | 数据库所在的文件夹 | `./data` |
| `FINANCE_DIST` | 建好的网页 app | `./dist` |
| `FINANCE_PORT` | 监听的 port | `8080` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP/HTTP JSON log 的去处 | 关 |

## 运作方式

```mermaid
flowchart LR
  M[Statement mail] --> P[Parser] -->|POST /api/v1/import| S[Bun server]
  B[Browser] -->|session| S
  A[Agent] -->|/mcp| S
  S --> D[(SQLite)]
```

合并到 `main` 就会自动部署：pull request 建好 bundle(`deploy/release.Dockerfile`)，land 把它送到 finance CT，由 carrel-deployd 运行 `deploy/carrel-start.sh`。

## 其他

给 AI agent 的结构化信息与开发说明在[英文版](README.md#for-ai-agents)。

## 授权

[MIT](LICENSE)
