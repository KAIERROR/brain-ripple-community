# Third-party notices: `@brain-ripple/agent-templates`

這個套件的三個內建 Agent 範本，角色說明取自 **agency-agents**。

- 來源：https://github.com/msitarzewski/agency-agents
- 原作者：AgentLand Contributors（倉庫維護者 msitarzewski）
- 授權：MIT（全文如下，取自來源倉庫的 `LICENSE`）
- 固定的來源 commit：`dca2ec4dfad654e7e0b355786aa79566ecdeb7d1`（2026-12-03）

| 範本 ID | 名稱 | 來源檔案 | 改動 |
| --- | --- | --- | --- |
| `agency-product-sprint-prioritizer` | 產品經理 | `product/product-sprint-prioritizer.md` | 去掉 YAML front matter；前面加上 Brain Ripple 共同規則；名稱與能力卡改寫成繁體中文。角色說明原文未改。 |
| `agency-engineering-code-reviewer` | 程式審查員 | `engineering/engineering-code-reviewer.md` | 同上 |
| `agency-marketing-content-creator` | 內容與社群行銷 | `marketing/marketing-content-creator.md` | 同上 |

原始檔案與授權原文放在 `upstream/`，`src/upstream.generated.ts` 由倉庫根目錄的 `scripts/generate-agent-templates.mjs` 從那裡產生。每個範本的 `source` 欄位也記錄倉庫、路徑、授權與 commit。

## MIT License（agency-agents）

```
MIT License

Copyright (c) 2025 AgentLand Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
