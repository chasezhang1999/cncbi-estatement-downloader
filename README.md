# CNCBI e-Statement Batch Downloader

中信银行（国际）（China CITIC Bank International / `ibanking.cncbinternational.com`）「电子结单/通知书」页面批量下载油猴脚本。

## 功能

- **零弹窗后台直下**：复用页面原有的加密接口 `/ibanking/service/v1/statement/statementUrl`，拦截 `window.open(GetStatement.aspx)` 并通过同域 `fetch` 直接下载 PDF 流，替代银行默认的 `estatement.pdf`。
- **账户总览页一键下载全部最新（`下载全部账户最新`）**：在「查阅电子结单」个人账户列表页自动添加勾选框，一键串行下载所有账户/信用卡各自最新 1 份结单。
- **以往结单页批量下载（`批量下载` / `下载最新` / `下载全部时段`）**：支持本时段勾选批量下载、一键下载最新 1 份，以及自动遍历「选择时段」下拉框里全部历史时段并按日期去重下载。
- **自动规范命名与校验**：按 `<结单类别>_YYYY-MM-DD.pdf` 命名（例如 `综合月结单_2026-10-31.pdf`），校验 `%PDF-` 文件头，支持中途停止与仅选失败项重试。

## 安装与更新

安装 [Tampermonkey](https://www.tampermonkey.net/) 后直接打开 Raw 链接安装（已配置 `@updateURL` 支持自动更新）：

https://raw.githubusercontent.com/chasezhang1999/cncbi-estatement-downloader/main/cncbi-estatement-downloader.user.js

## 使用说明

1. 登录中信银行（国际）网上银行，进入「账户及存款 → 查看电子结单 / 通知书」。
2. 在账户总览页可直接点「下载全部账户最新」；点进某个账户的「以往结单」后，可使用「批量下载」、「下载全部时段」或「下载最新」。
3. 首次批量下载时，浏览器顶部会提示「允许 `ibanking.cncbinternational.com` 下载多个文件」，点一次「允许」即可。

## 安全说明

纯前端脚本，仅在本地浏览器已登录的网银页面内运行，不含任何账号信息、不向第三方服务器发送任何请求。
