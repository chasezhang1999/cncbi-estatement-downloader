# CNCBI e-Statement Batch Downloader

中信银行（国际）（China CITIC Bank International / `ibanking.cncbinternational.com`）「电子结单/通知书」页面批量下载油猴脚本。

## 功能

- **零弹窗后台直下**：复用页面原有的加密接口 `/ibanking/service/v1/statement/statementUrl`，拦截 `window.open(GetStatement.aspx)` 并通过同域 `fetch` 直接下载 PDF 流，替代银行默认的 `estatement.pdf`。
- **账户总览页一键下载（`下载全部账户最新` / `全部卡未上传`）**：在「查阅电子结单」个人账户列表页可一键下载全部账户最新 1 份，也可点「全部卡未上传」自动依次点进每张信用卡的「以往结单」，按年份跳过 `已入库` 项一次性补齐全部未上传结单并返回总览页。
- **以往结单页批量下载（`批量下载` / `下载最新` / `下载全部年份`）**：支持本时段勾选批量下载、一键下载最新 1 份，以及直接按年份遍历「选择时段」里的历史年份（跳过「最近三个月」等重叠区间，连续 2 个空年份自动停止）。
- **登录后直达电子结单页**：登录进入网银主界面后自动展开「账户及存款」并跳至「查看电子结单 / 通知书」（单次会话仅自动跳一次，工具栏提供「登录后直达」开关可随时关闭）；在其他已登录页面右下角也提供一键「直达电子结单」快捷按钮。
- **关联个人账单站去重（可选）**：点击「关联账单站」填入自建账单站地址后，自动通过 `GET /api/state` 核对已上传结单并标出 `已入库`，总览页与以往结单页默认只勾选未上传项，并在「下载全部年份」中自动跳过已入库结单（综合月结单等非信用卡账单不受影响）。按住 Option/Alt 点击按钮或在油猴菜单「设置账单站地址」可修改或清除。
- **自动规范命名与校验**：按 `<结单类别>_YYYY-MM-DD.pdf` 命名（例如 `综合月结单_2026-10-31.pdf`），校验 `%PDF-` 文件头，支持中途停止与仅选失败项重试。
- **登录页密码管理器兼容**：在 `/ibanking/login` 页面解除右键菜单（`oncontextmenu`）与粘贴限制，为账号/密码框补齐稳定 `name`、标准 `autocomplete` 并将伪装成文本的密码框修正为 `type="password"`，方便配合 Bitwarden 等密码管理器自动填充（脚本本身不保存任何凭据）。

## Bitwarden 配合配置（可选）

装上本脚本后，登录页可直接按 `Cmd/Ctrl + Shift + L` 或**右键输入框 → Bitwarden → 自动填充**。由于信银登录页原本没有固定 `name`（且账号框 `id` 动态生成），如需更稳定地绑定，也可在 Bitwarden 对应条目（网址包含 `ibanking.cncbinternational.com`）里添加两条「关联（Linked）」自定义字段：

- 名称 `cncbi-username` → 关联 **Username**
- 名称 `cncbi-password` → 关联 **Password**

## 安装与更新

安装 [Tampermonkey](https://www.tampermonkey.net/) 后直接打开 Raw 链接安装（已配置 `@updateURL` 支持自动更新）：

https://raw.githubusercontent.com/chasezhang1999/cncbi-estatement-downloader/main/cncbi-estatement-downloader.user.js

## 使用说明

1. 登录中信银行（国际）网上银行，进入「账户及存款 → 查看电子结单 / 通知书」。
2. 在账户总览页可直接点「下载全部账户最新」；点进某个账户的「以往结单」后，可使用「批量下载」、「下载全部年份」或「下载最新」。
3. 首次批量下载时，浏览器顶部会提示「允许 `ibanking.cncbinternational.com` 下载多个文件」，点一次「允许」即可。

## 安全说明

纯前端脚本，仅在本地浏览器已登录的网银页面内运行，脚本源码不含任何账号或网址信息；仅当你主动配置「关联账单站」后，才会向你自己填写的账单站地址发送只读状态查询请求（复用浏览器现有登录态）。
