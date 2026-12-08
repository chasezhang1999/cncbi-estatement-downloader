// ==UserScript==
// @name         信银香港电子结单批量下载
// @namespace    chase.cncbi-estatement-downloader
// @version      0.6.0
// @description  在中信银行（国际）网上银行「电子结单/通知书」页面批量串行下载 PDF 结单，支持首页下载全部账户最新、全部卡未上传一键补齐、以往结单页按年份全量下载、登录后直达结单页、关联个人账单站自动标重与下载后自动推送入库，以及登录页 Bitwarden 自动填充兼容。
// @license      MIT
// @match        https://ibanking.cncbinternational.com/ibanking/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      *
// @homepageURL  https://github.com/chasezhang1999/cncbi-estatement-downloader
// @supportURL   https://github.com/chasezhang1999/cncbi-estatement-downloader/issues
// @updateURL    https://raw.githubusercontent.com/chasezhang1999/cncbi-estatement-downloader/main/cncbi-estatement-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/chasezhang1999/cncbi-estatement-downloader/main/cncbi-estatement-downloader.user.js
// ==/UserScript==

(() => {
  'use strict';

  const DOWNLOAD_DELAY_MS = 1200;
  const CAPTURE_TIMEOUT_MS = 15000;
  const LIST_LOAD_TIMEOUT_MS = 10000;
  const REVOKE_DELAY_MS = 15000;
  const MAX_CONSECUTIVE_ERRORS = 2;
  const MAX_CONSECUTIVE_EMPTY_YEARS = 2;
  const STYLE_ID = 'cncbi-dl-style';
  const BAR_ID = 'cncbi-dl-bar';
  const FLOAT_ID = 'cncbi-dl-float';
  const STORAGE_AUTO_JUMP = 'cncbi_dl_auto_jump';
  const SESSION_AUTO_JUMPED = 'cncbi_dl_auto_jumped';
  const SESSION_LAST_ACCOUNT = 'cncbi_dl_last_account';
  const GM_CARDS_SITE_URL = 'cardsSiteUrl';
  const GM_CARDS_AUTO_PUSH = 'cardsAutoPush';

  function cleanText(text) {
    return String(text || '')
      .replace(/[\u00a0\s]+/g, ' ')
      .trim();
  }

  function sanitizeFilenamePart(text, maxLen = 100) {
    return cleanText(text)
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s-]+|[.\s-]+$/g, '')
      .slice(0, maxLen)
      .trim();
  }

  function parseDateLabel(rawDate) {
    const text = cleanText(rawDate);
    if (!text) return '';

    // DD/MM/YYYY or DD-MM-YYYY (CNCBI default: 31/10/2026)
    let m = text.match(/(\d{1,2})[\/.\-](\d{1,2})[\/.\-](20\d{2})/);
    if (m) {
      return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }

    // YYYY/MM/DD or YYYY-MM-DD
    m = text.match(/(20\d{2})[\/.\-](\d{1,2})[\/.\-](\d{1,2})/);
    if (m) {
      return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }

    // 2026年10月31日
    m = text.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日號号]?/);
    if (m) {
      return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }

    return sanitizeFilenamePart(text, 30);
  }

  function extractHistoryAccountTitle(headingText) {
    const firstLine = String(headingText || '').split(/[\r\n]+/)[0];
    const text = cleanText(firstLine);
    const m = text.match(/(?:以往结单|以往結單|Past Statements?)\s*[:：]\s*(.+)$/i);
    if (!m) return '';
    const cleaned = m[1].split(/(?:选择时段|選擇時段|Select Period|批量下载|下载全部)/i)[0];
    return sanitizeFilenamePart(cleaned, 90);
  }

  function listMatchesYear(items, targetYear) {
    if (!targetYear || !items || items.length === 0) return true;
    return items.some((it) => String(it.dateStr || '').startsWith(targetYear));
  }

  function detectTableSchema(headerTexts) {
    const cols = (headerTexts || []).map((t) => cleanText(t));
    const idxCategory = cols.findIndex((c) => /结单类别|結單類別|Statement Type|Account/i.test(c));
    const idxDate = cols.findIndex((c) => /结单日期|結單日期|通知书日期|通知書日期|Date/i.test(c));
    const idxLatest = cols.findIndex((c) => /最新结单|最新結單|Latest/i.test(c));
    const idxPast = cols.findIndex((c) => /以往结单|以往結單|Past/i.test(c));
    const idxStatement = cols.findIndex((c) => /电子结单|電子結單|e-?Statement|电子通知书|電子通知書|e-?Advice/i.test(c));

    if (idxCategory >= 0 && idxLatest >= 0) {
      return {
        mode: 'overview',
        categoryCol: idxCategory,
        dateCol: idxDate >= 0 ? idxDate : 1,
        actionCol: idxLatest,
        pastCol: idxPast,
      };
    }

    if (idxDate >= 0 && (idxStatement >= 0 || idxLatest >= 0)) {
      return {
        mode: 'history',
        categoryCol: idxCategory,
        dateCol: idxDate,
        actionCol: idxStatement >= 0 ? idxStatement : idxLatest,
        pastCol: -1,
      };
    }

    return null;
  }

  function isStatementUrl(url) {
    if (!url) return false;
    return /GetStatement\.aspx|\/eStatement\/|statement.*\.pdf/i.test(String(url));
  }

  function createFilenameAllocator(sharedCounts = new Map()) {
    return (prefix, dateStr) => {
      const safePrefix = sanitizeFilenamePart(prefix, 95) || 'CNCBI_eStatement';
      const safeDate = sanitizeFilenamePart(dateStr, 24) || 'statement';
      const base = `${safePrefix}_${safeDate}`;
      const count = (sharedCounts.get(base) || 0) + 1;
      sharedCounts.set(base, count);
      return count === 1 ? `${base}.pdf` : `${base}_${count}.pdf`;
    };
  }

  function isPdfBuffer(buffer) {
    if (!buffer || buffer.byteLength < 5) return false;
    const limit = Math.min(buffer.byteLength, 2048);
    const bytes = new Uint8Array(buffer, 0, limit);
    for (let i = 0; i <= bytes.length - 5; i++) {
      if (
        bytes[i] === 0x25 &&     // %
        bytes[i + 1] === 0x50 && // P
        bytes[i + 2] === 0x44 && // D
        bytes[i + 3] === 0x46 && // F
        bytes[i + 4] === 0x2d    // -
      ) {
        return true;
      }
    }
    return false;
  }

  function extractPeriodYear(label) {
    const cleaned = cleanText(label);
    const m = cleaned.match(/^(20\d{2})\s*年?$/);
    return m ? m[1] : null;
  }

  function selectOptimalPeriodLabels(labels) {
    const unique = [...new Set((labels || []).map((l) => cleanText(l)).filter(Boolean))];
    const yearLabels = unique
      .filter((l) => extractPeriodYear(l) !== null)
      .sort((a, b) => Number(extractPeriodYear(b)) - Number(extractPeriodYear(a)));
    if (yearLabels.length > 0) {
      return { mode: 'years', labels: yearLabels };
    }
    const nonCustom = unique.filter((l) => !/自定|自訂|custom/i.test(l));
    return { mode: 'periods', labels: nonCustom.length > 0 ? nonCustom : unique };
  }

  function formatYearsSummary(years) {
    const list = [...new Set((years || []).map((y) => extractPeriodYear(y) || cleanText(y)).filter(Boolean))];
    if (list.length === 0) return '无记录';
    if (list.length <= 2) return list.join('、');
    return `${list[0]}–${list[list.length - 1]}，共 ${list.length} 年`;
  }

  function classifyLoginInputs(descriptors) {
    let userIdx = -1;
    let passIdx = -1;

    for (let i = 0; i < descriptors.length; i++) {
      const d = descriptors[i];
      const hint = cleanText(d.hint || '');
      const cls = String(d.className || '');
      const type = String(d.type || 'text').toLowerCase();

      if (passIdx < 0 && (type === 'password' || /\btext-s\b/.test(cls) || /password|密码|密碼|\bpin\b/i.test(hint))) {
        passIdx = i;
        continue;
      }
      if (userIdx < 0 && (/login\s*id|user\s*name|user\s*id|登入名称|登入名稱|登录名|登入名|用户名|用戶名/i.test(hint) || d.maxLength === 15)) {
        userIdx = i;
      }
    }

    if (descriptors.length === 2) {
      if (userIdx < 0 && passIdx === 1) userIdx = 0;
      else if (passIdx < 0 && userIdx === 0) passIdx = 1;
      else if (userIdx < 0 && passIdx < 0) {
        userIdx = 0;
        passIdx = 1;
      }
    }

    return { userIdx, passIdx };
  }

  function extractLast4Digits(text) {
    const matches = String(text || '').match(/\d{4,}/g);
    if (!matches || matches.length === 0) return '';
    return matches[matches.length - 1].slice(-4);
  }

  function normalizeCardsSiteUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const u = new URL(withProto);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      return u.origin;
    } catch (_) {
      return '';
    }
  }

  function buildUploadedIndex(statementsObj) {
    const exactKeys = new Set();
    const ymKeys = new Set();
    const digitsSet = new Set();
    let count = 0;
    for (const st of Object.values(statementsObj || {})) {
      if (!st || st.x) continue;
      const digits = extractLast4Digits(st.digits);
      const dm = String(st.statementDate || '').match(/(20\d{2}-\d{2})(?:-(\d{2}))?/);
      if (!digits || !dm) continue;
      const ym = dm[1];
      digitsSet.add(digits);
      ymKeys.add(`${digits}|${ym}`);
      if (dm[2]) exactKeys.add(`${digits}|${ym}-${dm[2]}`);
      count++;
    }
    return { exactKeys, ymKeys, digitsSet, count };
  }

  function isCreditCardLabel(label, index = null) {
    const text = cleanText(label);
    if (!text) return false;
    const digits = extractLast4Digits(text);
    if (digits && index?.digitsSet?.has(digits)) return true;
    if (/信用卡|Credit\s*Card|萬事達|万事达|Mastercard|Visa|銀聯|银联|UnionPay|雙幣|双币/i.test(text)) {
      return true;
    }
    return /\d{12,19}/.test(text);
  }

  function isUploadedInIndex(index, accountLabel, dateStr) {
    if (!index || index.count === 0) return false;
    const digits = extractLast4Digits(accountLabel);
    if (!digits) return false;
    const m = String(dateStr || '').match(/(20\d{2}-\d{2})(?:-(\d{2}))?/);
    if (!m) return false;
    const ym = m[1];
    if (m[2] && index.exactKeys.has(`${digits}|${ym}-${m[2]}`)) return true;
    return index.ymKeys.has(`${digits}|${ym}`);
  }

  // Export pure helpers for Node.js unit tests without affecting browser runtime.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      cleanText,
      sanitizeFilenamePart,
      parseDateLabel,
      extractHistoryAccountTitle,
      detectTableSchema,
      isStatementUrl,
      createFilenameAllocator,
      isPdfBuffer,
      extractPeriodYear,
      selectOptimalPeriodLabels,
      formatYearsSummary,
      listMatchesYear,
      classifyLoginInputs,
      extractLast4Digits,
      normalizeCardsSiteUrl,
      buildUploadedIndex,
      isCreditCardLabel,
      isUploadedInIndex,
    };
    return;
  }

  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  function gmGet(key, fallback = '') {
    try {
      return typeof GM_getValue === 'function' ? GM_getValue(key, fallback) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(key, value);
    } catch (_) {}
  }

  function isAutoPushEnabled() {
    return gmGet(GM_CARDS_AUTO_PUSH, true) !== false;
  }

  function setAutoPushEnabled(enabled) {
    gmSet(GM_CARDS_AUTO_PUSH, Boolean(enabled));
  }

  async function toBase64(data) {
    const buf = data instanceof ArrayBuffer
      ? data
      : (typeof data?.arrayBuffer === 'function' ? await data.arrayBuffer() : data);
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const chunk = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function pushPdfToCardsSite(data, filename) {
    return new Promise((resolve) => {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl || !isAutoPushEnabled() || typeof GM_xmlhttpRequest !== 'function') {
        resolve({ skipped: true });
        return;
      }
      Promise.resolve(toBase64(data)).then((pdfBase64) => {
        GM_xmlhttpRequest({
          method: 'POST',
          url: `${siteUrl}/api/statement/import`,
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify({ filename, pdfBase64, source: 'userscript' }),
          anonymous: false,
          timeout: 30000,
          onload(res) {
            if (res.status === 401 || res.status === 403) {
              resolve({ ok: false, authRequired: true, message: '账单站未登录' });
              return;
            }
            let parsed = null;
            try { parsed = JSON.parse(res.responseText); } catch (_) {}
            if (res.status < 200 || res.status >= 300 || !parsed?.ok) {
              resolve({ ok: false, message: parsed?.error || `HTTP ${res.status}` });
              return;
            }
            resolve({
              ok: true,
              imported: Number(parsed.imported || 0),
              updated: Number(parsed.updated || 0),
              alreadyExists: !parsed.unsupported && Number(parsed.imported || 0) === 0 && Number(parsed.updated || 0) === 0 && Number(parsed.skipped || 0) > 0,
              unsupported: Boolean(parsed.unsupported),
              resolvedPending: Number(parsed.resolvedPending || 0),
            });
          },
          onerror() { resolve({ ok: false, message: '连接失败' }); },
          ontimeout() { resolve({ ok: false, message: '超时' }); },
        });
      }).catch((e) => resolve({ ok: false, message: e?.message || '编码失败' }));
    });
  }

  function formatPushRowStatus(pushRes, filename) {
    if (!pushRes || pushRes.skipped) return { state: 'ok', text: '已保存', title: filename };
    if (pushRes.ok) {
      if (pushRes.imported > 0) return { state: 'ok', text: '已推送入库', title: `${filename}（已自动入库账单站）` };
      if (pushRes.updated > 0) return { state: 'ok', text: '已推送更新', title: `${filename}（已更新账单站记录）` };
      if (pushRes.alreadyExists) return { state: 'uploaded', text: '已保存·站内已有', title: `${filename}（账单站中已存在）` };
      if (pushRes.unsupported) return { state: 'ok', text: '已保存(非信用卡)', title: `${filename}（非信用卡结单，仅本地保存）` };
      return { state: 'ok', text: '已保存', title: filename };
    }
    if (pushRes.authRequired) return { state: 'ok', text: '已保存(未登录)', title: `${filename}（账单站未登录，点按钮登录后重试）` };
    return { state: 'ok', text: '已保存(推送失败)', title: `${filename}（推送失败：${pushRes.message || '未知错误'}）` };
  }

  function appendPushSummary(baseText, stats) {
    if (!stats) return baseText;
    const parts = [];
    if (stats.imported > 0) parts.push(`推送入库 ${stats.imported}`);
    if (stats.updated > 0) parts.push(`更新 ${stats.updated}`);
    if (stats.authRequired) parts.push('账单站未登录未推送');
    else if (stats.failed > 0) parts.push(`推送失败 ${stats.failed}`);
    return parts.length > 0 ? `${baseText} · ${parts.join('，')}` : baseText;
  }

  function fetchCardsUploadedIndex(siteUrl) {
    return new Promise((resolve) => {
      if (!siteUrl || typeof GM_xmlhttpRequest !== 'function') {
        resolve({ ok: false, reason: 'unconfigured' });
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url: `${siteUrl}/api/state`,
        anonymous: false,
        timeout: 10000,
        onload(res) {
          if (res.status === 401 || res.status === 403) {
            resolve({ ok: false, authRequired: true });
            return;
          }
          if (res.status < 200 || res.status >= 300) {
            resolve({ ok: false, reason: `HTTP ${res.status}` });
            return;
          }
          try {
            const parsed = JSON.parse(res.responseText);
            resolve({ ok: true, index: buildUploadedIndex(parsed?.data?.statements || {}) });
          } catch (_) {
            resolve({ ok: false, reason: '解析失败' });
          }
        },
        onerror() { resolve({ ok: false, reason: '连接失败' }); },
        ontimeout() { resolve({ ok: false, reason: '超时' }); },
      });
    });
  }

  function loadPersistedAccountLabel() {
    try {
      return sessionStorage.getItem(SESSION_LAST_ACCOUNT) || '';
    } catch (_) {
      return '';
    }
  }

  function savePersistedAccountLabel(label) {
    try {
      if (label) sessionStorage.setItem(SESSION_LAST_ACCOUNT, label);
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // Runtime hooks: capture GetStatement.aspx from pageWin.open ONLY while a
  // batch download is running, and passively track statement list XHR reloads.
  // ---------------------------------------------------------------------------
  const runtime = {
    origWindowOpen: pageWin.open.bind(pageWin),
    origAnchorClick: pageWin.HTMLAnchorElement.prototype.click,
    listSeq: 0,
    listWaiters: new Set(),
    activeCapture: null,
    lastClickedAccountLabel: loadPersistedAccountLabel(),
  };

  function installRuntimeHooks() {
    if (pageWin.__cncbiDlHooksInstalled) return;
    pageWin.__cncbiDlHooksInstalled = true;

    const origXhrOpen = pageWin.XMLHttpRequest.prototype.open;
    const origXhrSend = pageWin.XMLHttpRequest.prototype.send;

    pageWin.XMLHttpRequest.prototype.open = function (method, url) {
      this.__cncbiDlUrl = String(url || '');
      return origXhrOpen.apply(this, arguments);
    };

    pageWin.XMLHttpRequest.prototype.send = function () {
      const url = this.__cncbiDlUrl || '';
      if (/\/statement\//i.test(url)) {
        if (/statementUrl/i.test(url)) {
          this.addEventListener('load', () => {
            if (runtime.activeCapture && (this.status < 200 || this.status >= 300)) {
              runtime.activeCapture.reject(new Error(`接口异常 (HTTP ${this.status})`));
            }
          }, { once: true });
          this.addEventListener('error', () => {
            if (runtime.activeCapture) {
              runtime.activeCapture.reject(new Error('获取结单链接失败'));
            }
          }, { once: true });
        } else {
          const notify = () => {
            runtime.listSeq += 1;
            for (const fn of [...runtime.listWaiters]) {
              fn(runtime.listSeq);
            }
          };
          this.addEventListener('load', notify, { once: true });
          this.addEventListener('error', notify, { once: true });
        }
      }
      return origXhrSend.apply(this, arguments);
    };

    pageWin.open = function (url) {
      if (runtime.activeCapture && isStatementUrl(url)) {
        runtime.activeCapture.resolve(String(url));
        return { closed: true, focus() {}, close() {} };
      }
      return runtime.origWindowOpen.apply(pageWin, arguments);
    };
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function waitForListXhr(prevSeq, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      if (runtime.listSeq > prevSeq) {
        resolve(true);
        return;
      }
      let settled = false;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        runtime.listWaiters.delete(onList);
        signal?.removeEventListener('abort', onAbort);
      };
      const onList = (seq) => {
        if (!settled && seq > prevSeq) {
          cleanup();
          resolve(true);
        }
      };
      const onAbort = () => {
        if (!settled) {
          cleanup();
          reject(new DOMException('Aborted', 'AbortError'));
        }
      };
      const timer = setTimeout(() => {
        if (!settled) {
          cleanup();
          resolve(false);
        }
      }, timeoutMs);
      runtime.listWaiters.add(onList);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function waitForCondition(predicate, timeoutMs, signal, pollMs = 80) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const val = predicate();
      if (val) return val;
      await sleep(pollMs, signal);
    }
    return null;
  }

  function triggerBlobDownload(buffer, filename) {
    const blob = new Blob([buffer], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    runtime.origAnchorClick.call(a);
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
  }

  function captureStatementUrlByClick(actionEl, signal) {
    if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (runtime.activeCapture === capture) {
          runtime.activeCapture = null;
        }
        if (err) reject(err);
        else resolve(val);
      };

      const capture = {
        resolve: (u) => finish(null, u),
        reject: (e) => finish(e),
      };
      const onAbort = () => finish(new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(() => finish(new Error('未捕获到结单链接')), CAPTURE_TIMEOUT_MS);

      signal?.addEventListener('abort', onAbort, { once: true });
      runtime.activeCapture = capture;

      try {
        actionEl.click();
      } catch (err) {
        finish(err);
      }
    });
  }

  async function downloadItemPdf(item, filename, signal) {
    const pdfUrl = await captureStatementUrlByClick(item.actionEl, signal);

    const res = await pageWin.fetch(pdfUrl, {
      method: 'GET',
      credentials: 'include',
      signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const buffer = await res.arrayBuffer();
    if (!isPdfBuffer(buffer)) {
      const preview = new TextDecoder('utf-8', { fatal: false })
        .decode(buffer.slice(0, 400))
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const hint = /登[入錄]|session|timeout|超[時时]|逾[時时]/i.test(preview)
        ? '会话可能已超时'
        : '返回的不是 PDF';
      throw new Error(hint);
    }

    triggerBlobDownload(buffer, filename);
    const pushRes = await recordPushResult(await pushPdfToCardsSite(buffer, filename));
    return { pushRes };
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${BAR_ID} {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        margin: 8px 0 12px;
        padding: 7px 10px;
        background: #faf8f6;
        border: 1px solid #e6ddd7;
        border-radius: 6px;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif;
        font-size: 12px;
        color: #2c2c2c;
        line-height: 1.4;
      }
      #${BAR_ID} .cncbi-dl-btn {
        appearance: none;
        border: 1px solid #e35205;
        background: #e35205;
        color: #fff;
        font-size: 12px;
        font-weight: 500;
        padding: 4px 10px;
        border-radius: 4px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${BAR_ID} .cncbi-dl-btn:hover:not(:disabled) {
        background: #c84603;
        border-color: #c84603;
      }
      #${BAR_ID} .cncbi-dl-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      #${BAR_ID} .cncbi-dl-link {
        appearance: none;
        border: 1px solid #d5ccc6;
        background: #fff;
        color: #333;
        font-size: 12px;
        padding: 4px 8px;
        border-radius: 4px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${BAR_ID} .cncbi-dl-link:hover:not(:disabled) {
        background: #f3ede9;
      }
      #${BAR_ID} .cncbi-dl-link:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      #${BAR_ID} .cncbi-dl-btn.is-stop,
      #${BAR_ID} .cncbi-dl-link.is-stop {
        background: #4b4b4b;
        border-color: #4b4b4b;
        color: #fff;
        font-weight: 500;
      }
      #${BAR_ID} .cncbi-dl-btn.is-stop:hover,
      #${BAR_ID} .cncbi-dl-link.is-stop:hover {
        background: #333;
        border-color: #333;
      }
      #${BAR_ID} .cncbi-dl-sep {
        width: 1px;
        height: 14px;
        background: #dfd7d1;
      }
      #${BAR_ID} .cncbi-dl-status {
        margin-left: auto;
        color: #555;
        font-variant-numeric: tabular-nums;
      }
      #${BAR_ID} .cncbi-dl-status.is-error { color: #b42318; }
      #${BAR_ID} .cncbi-dl-status.is-done { color: #157347; }
      .cncbi-dl-cb {
        vertical-align: middle;
        width: 14px;
        height: 14px;
        margin: 0 8px 0 0;
        cursor: pointer;
        accent-color: #e35205;
      }
      .cncbi-dl-tag {
        display: inline-block;
        margin-left: 8px;
        font-size: 11px;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", Arial, sans-serif;
        font-variant-numeric: tabular-nums;
      }
      .cncbi-dl-tag.is-loading { color: #666; }
      .cncbi-dl-tag.is-ok { color: #157347; }
      .cncbi-dl-tag.is-uploaded { color: #0f766e; }
      .cncbi-dl-tag.is-err { color: #b42318; }
      #${BAR_ID} .cncbi-dl-link.is-warn {
        border-color: #d97706;
        color: #b45309;
      }
      #${BAR_ID} .cncbi-dl-opt {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        color: #555;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
      }
      #${BAR_ID} .cncbi-dl-opt input {
        margin: 0;
        cursor: pointer;
        accent-color: #e35205;
      }
      #${FLOAT_ID} {
        position: fixed;
        right: 20px;
        bottom: 20px;
        z-index: 9999;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 8px;
        background: #fff;
        border: 1px solid #e6ddd7;
        border-radius: 999px;
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.12);
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif;
        font-size: 12px;
      }
      #${FLOAT_ID} button {
        appearance: none;
        border: 1px solid #e35205;
        background: #e35205;
        color: #fff;
        font-size: 12px;
        font-weight: 500;
        padding: 4px 10px;
        border-radius: 999px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${FLOAT_ID} button:hover {
        background: #c84603;
        border-color: #c84603;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------------------------------------------------------------------------
  // Login page Bitwarden / password manager autofill compatibility
  // ---------------------------------------------------------------------------
  function isOnLoginPage() {
    return /\/ibanking\/login/i.test(location.pathname);
  }

  function getInputHintText(input) {
    const parts = [
      input.getAttribute('aria-label'),
      input.getAttribute('placeholder'),
    ];
    if (input.id) {
      try {
        const label = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
        if (label) parts.push(label.textContent);
      } catch (_) {
        // Ignore invalid CSS selector characters.
      }
    }
    const wrapper = input.closest('[class*="field" i], [class*="form-item" i], [class*="input" i]')?.parentElement
      || input.parentElement?.parentElement;
    if (wrapper) {
      parts.push(cleanText(wrapper.textContent).slice(0, 80));
    }
    return parts.filter(Boolean).join(' ');
  }

  function enhanceLoginInputs() {
    if (!isOnLoginPage()) return;

    try {
      sessionStorage.removeItem(SESSION_AUTO_JUMPED);
    } catch (_) {
      // Ignore storage errors.
    }

    if (document.oncontextmenu) document.oncontextmenu = null;
    if (document.body?.hasAttribute('oncontextmenu')) {
      document.body.removeAttribute('oncontextmenu');
    }
    if (document.body?.oncontextmenu) document.body.oncontextmenu = null;

    const candidates = [...document.querySelectorAll('input')].filter((el) => {
      const t = (el.type || 'text').toLowerCase();
      return (t === 'text' || t === 'password') && !el.disabled && !el.readOnly && !el.closest('aside, nav');
    });
    if (candidates.length === 0) return;

    const descriptors = candidates.map((el) => ({
      type: el.type,
      className: el.className,
      maxLength: el.maxLength,
      hint: getInputHintText(el),
    }));
    const { userIdx, passIdx } = classifyLoginInputs(descriptors);

    const userInput = userIdx >= 0 ? candidates[userIdx] : null;
    if (userInput) {
      if (userInput.getAttribute('name') !== 'cncbi-username') {
        userInput.setAttribute('name', 'cncbi-username');
      }
      if (userInput.getAttribute('autocomplete') !== 'username') {
        userInput.setAttribute('autocomplete', 'username');
      }
      if (!userInput.getAttribute('aria-label')) {
        userInput.setAttribute('aria-label', 'username');
      }
    }

    const passInput = passIdx >= 0 ? candidates[passIdx] : null;
    if (passInput) {
      if (passInput.getAttribute('name') !== 'cncbi-password') {
        passInput.setAttribute('name', 'cncbi-password');
      }
      if (passInput.getAttribute('autocomplete') !== 'current-password') {
        passInput.setAttribute('autocomplete', 'current-password');
      }
      if (!passInput.getAttribute('aria-label')) {
        passInput.setAttribute('aria-label', 'password');
      }
      if (passInput.type === 'text' && !passInput.dataset.cncbiTypePatched) {
        passInput.dataset.cncbiTypePatched = '1';
        passInput.type = 'password';
      }
    }
  }

  function installLoginAutofillHelpers() {
    if (pageWin.__cncbiDlLoginHelpersInstalled) return;
    pageWin.__cncbiDlLoginHelpersInstalled = true;

    const allowEventOnLogin = (e) => {
      if (isOnLoginPage()) {
        e.stopImmediatePropagation();
      }
    };
    pageWin.addEventListener('contextmenu', allowEventOnLogin, true);
    pageWin.addEventListener('paste', allowEventOnLogin, true);
  }

  function isOnEstatementPage() {
    return (
      location.pathname.includes('/estatement') ||
      Boolean(document.querySelector('tr.im-table2-row'))
    );
  }

  function findActiveStatementTable() {
    const tables = [...document.querySelectorAll('table')].filter((t) => t.offsetParent !== null);
    for (const table of tables) {
      const rows = [...table.querySelectorAll('tr.im-table2-row')];
      if (rows.length === 0) continue;
      const headerRow = rows.find((r) => !r.classList.contains('table-row-hover')) || rows[0];
      const headerTexts = [...headerRow.cells].map((td) => cleanText(td.textContent));
      const schema = detectTableSchema(headerTexts);
      if (schema) {
        return { table, schema };
      }
    }
    return null;
  }

  function getHistoryAccountName() {
    const headingRe = /(?:以往结单|以往結單|Past Statements?)\s*[:：]/i;
    const candidates = [...document.querySelectorAll('h1, h2, h3, h4, p, div, span')].filter((el) => {
      if (el.offsetParent === null) return false;
      if (el.closest(`#${BAR_ID}, .im-dropdown-field, table, aside, nav`)) return false;
      if (el.querySelector(`#${BAR_ID}, .im-dropdown-field, table`)) return false;
      const text = cleanText(el.textContent);
      return text.length > 0 && text.length < 120 && headingRe.test(text);
    });

    // Pick the deepest (innermost) matching heading node so sibling dropdown/toolbar text is never included.
    let best = null;
    let bestScore = -1;
    for (const el of candidates) {
      let depth = 0;
      for (let p = el.parentElement; p; p = p.parentElement) depth++;
      const score = (el.children.length === 0 ? 1000 : 0) + depth;
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }

    const parsed = best ? extractHistoryAccountTitle(best.textContent) : '';
    if (parsed && runtime.lastClickedAccountLabel && runtime.lastClickedAccountLabel.includes(parsed)) {
      return runtime.lastClickedAccountLabel;
    }
    return parsed || runtime.lastClickedAccountLabel || 'CNCBI_eStatement';
  }

  function findViewClickable(cell) {
    if (!cell) return null;
    const candidates = [...cell.querySelectorAll('a, button, [role="button"], [role="link"], span')];
    const exact = candidates.find((el) => /^(查阅|查閱|View)$/i.test(cleanText(el.textContent)));
    if (exact) return exact;
    if (/^(查阅|查閱|View)$/i.test(cleanText(cell.textContent))) {
      return cell.firstElementChild || cell;
    }
    return null;
  }

  function readTableItems(found) {
    if (!found) return { mode: null, items: [] };
    const { table, schema } = found;
    const dataRows = [...table.querySelectorAll('tr.im-table2-row.table-row-hover')].filter(
      (r) => r.offsetParent !== null
    );
    const historyPrefix = schema.mode === 'history' ? getHistoryAccountName() : '';
    const items = [];

    for (const tr of dataRows) {
      const cells = [...tr.cells];
      const actionCell = cells[schema.actionCol];
      const actionEl = findViewClickable(actionCell);
      if (!actionEl) continue;

      const dateCell = cells[schema.dateCol];
      const firstCell = cells[0];
      const rawDate = cleanText(dateCell?.textContent || '');
      const dateStr = parseDateLabel(rawDate) || 'statement';

      let prefix = historyPrefix;
      let pastEl = null;
      if (schema.mode === 'overview') {
        const catCell = cells[schema.categoryCol];
        const cloned = catCell ? catCell.cloneNode(true) : null;
        if (cloned) {
          cloned.querySelectorAll('.cncbi-dl-cb, .cncbi-dl-tag').forEach((n) => n.remove());
          prefix = sanitizeFilenamePart(cloned.textContent, 95) || 'CNCBI_eStatement';
        }
        // Track which account user opens into "以往结单" so history filenames keep the full card/account number.
        const pastCell = schema.pastCol >= 0 ? cells[schema.pastCol] : null;
        pastEl = findViewClickable(pastCell);
        if (pastEl && !pastEl.dataset.cncbiTrackBound) {
          pastEl.dataset.cncbiTrackBound = '1';
          const capturedPrefix = prefix;
          pastEl.addEventListener('click', () => {
            runtime.lastClickedAccountLabel = capturedPrefix;
            savePersistedAccountLabel(capturedPrefix);
          });
        }
      }

      items.push({
        mode: schema.mode,
        tr,
        anchorCell: firstCell,
        actionEl,
        pastEl,
        prefix,
        dateStr,
        dedupeKey: `${prefix}|${dateStr}`,
        checkbox: firstCell?.querySelector(':scope > .cncbi-dl-cb') || null,
        statusEl: firstCell?.querySelector(':scope > .cncbi-dl-tag') || null,
      });
    }

    return { mode: schema.mode, items };
  }

  function setRowStatus(item, state, text, title = '') {
    const tag = item?.anchorCell?.querySelector(':scope > .cncbi-dl-tag');
    if (!tag) return;
    tag.className = 'cncbi-dl-tag' + (state ? ` is-${state}` : '');
    tag.textContent = text;
    tag.title = title;
  }

  // ---------------------------------------------------------------------------
  // Period dropdown automation (View 2: 选择时段)
  // ---------------------------------------------------------------------------
  function findImDropdownField() {
    const fields = [...document.querySelectorAll('.im-dropdown-field')].filter(
      (el) => el.offsetParent !== null && !el.closest('aside, nav')
    );
    return fields.find((f) => /选择时段|選擇時段|Select Period|Period/i.test(f.querySelector('.im-dropdown-field-header')?.textContent || ''))
      || fields[0]
      || null;
  }

  function findPeriodDropdownTrigger() {
    const imField = findImDropdownField();
    if (imField) {
      const btn = imField.querySelector('.container .input[role="button"], .container .input, .container');
      return { kind: 'im-dropdown', field: imField, el: btn || imField };
    }

    const nativeSel = [...document.querySelectorAll('select')].find(
      (s) => s.offsetParent !== null && !s.closest('aside, nav')
    );
    if (nativeSel) return { kind: 'select', el: nativeSel };

    return null;
  }

  function getCurrentPeriodText(trigger) {
    if (!trigger) return '';
    if (trigger.kind === 'im-dropdown') {
      const txtEl = trigger.field.querySelector('.container .input .text');
      const inputBtn = trigger.field.querySelector('.container .input');
      return cleanText(txtEl?.textContent || inputBtn?.getAttribute('aria-label') || '');
    }
    if (trigger.kind === 'select') {
      return cleanText(trigger.el.selectedOptions?.[0]?.text || '');
    }
    return cleanText(trigger.el?.textContent || '');
  }

  function getImDropdownItems(field) {
    if (!field) return [];
    const items = [...field.querySelectorAll('.im-dropdown-field-data-list li.im-list-item')];
    return items.map((li) => {
      const labelEl = li.querySelector('label.im-list-item-wrap');
      const headline = li.querySelector('.im-list-item-headline');
      const radioEl = li.querySelector('input[type="radio"]');
      const text = cleanText(headline?.textContent || labelEl?.getAttribute('aria-label') || li.textContent);
      return {
        li,
        clickTarget: labelEl || radioEl || li,
        radioEl,
        text,
      };
    }).filter((item) => Boolean(item.text));
  }

  function isImDropdownOpen(field) {
    const inputBtn = field?.querySelector('.container .input[role="button"], .container .input');
    if (inputBtn?.getAttribute('aria-expanded') === 'true') return true;
    const dataList = field?.querySelector('.im-dropdown-field-data-list');
    return Boolean(dataList && dataList.offsetParent !== null);
  }

  async function ensureImDropdownOpen(trigger, signal) {
    if (isImDropdownOpen(trigger.field)) return true;
    trigger.el.click();
    const opened = await waitForCondition(() => isImDropdownOpen(trigger.field), 1800, signal);
    return Boolean(opened);
  }

  async function readAllPeriodLabels(trigger, signal) {
    if (!trigger) return [];
    if (trigger.kind === 'im-dropdown') {
      let items = getImDropdownItems(trigger.field);
      if (items.length === 0) {
        await ensureImDropdownOpen(trigger, signal);
        items = getImDropdownItems(trigger.field);
      }
      return items.map((it) => it.text);
    }
    if (trigger.kind === 'select') {
      return [...trigger.el.options]
        .filter((o) => !o.disabled && cleanText(o.text))
        .map((o) => cleanText(o.text));
    }
    return [];
  }

  async function selectPeriodByLabel(trigger, label, signal) {
    if (!trigger) return false;
    if (getCurrentPeriodText(trigger) === label) return true;

    const prevSeq = runtime.listSeq;
    const prevFirstDate = readTableItems(findActiveStatementTable()).items[0]?.dateStr || '';
    const targetYear = extractPeriodYear(label);

    if (trigger.kind === 'im-dropdown') {
      await ensureImDropdownOpen(trigger, signal);
      const items = getImDropdownItems(trigger.field);
      const target = items.find((it) => it.text === label);
      if (!target) return false;
      target.clickTarget.click();
      const switched = await waitForCondition(() => getCurrentPeriodText(trigger) === label, 600, signal);
      if (!switched && target.radioEl && target.radioEl !== target.clickTarget) {
        target.radioEl.click();
        await waitForCondition(() => getCurrentPeriodText(trigger) === label, 1500, signal);
      }
    } else if (trigger.kind === 'select') {
      const opt = [...trigger.el.options].find((o) => cleanText(o.text) === label);
      if (!opt) return false;
      trigger.el.value = opt.value;
      trigger.el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      return false;
    }

    await waitForListXhr(prevSeq, LIST_LOAD_TIMEOUT_MS, signal);
    await sleep(350, signal);

    if (targetYear) {
      await waitForCondition(() => {
        const curItems = readTableItems(findActiveStatementTable()).items;
        if (curItems.length === 0) return true;
        if (listMatchesYear(curItems, targetYear)) return true;
        return curItems[0]?.dateStr !== prevFirstDate && listMatchesYear(curItems, targetYear);
      }, 2500, signal);
    }

    return true;
  }

  // ---------------------------------------------------------------------------
  // Fast navigation to e-Statement page after login
  // ---------------------------------------------------------------------------
  let autoJumpInFlight = false;
  let floatShortcutEl = null;

  function isAutoJumpEnabled() {
    try {
      return localStorage.getItem(STORAGE_AUTO_JUMP) !== '0';
    } catch (_) {
      return true;
    }
  }

  function setAutoJumpEnabled(enabled) {
    try {
      localStorage.setItem(STORAGE_AUTO_JUMP, enabled ? '1' : '0');
    } catch (_) {
      // Ignore storage errors.
    }
    if (ui?.autoJumpCb) {
      ui.autoJumpCb.checked = enabled;
    }
  }

  function isTrulyVisible(el) {
    if (!el || el.offsetParent === null) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) return false;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.opacity === '0') return false;
    let cur = el.parentElement;
    for (let depth = 0; cur && depth < 8; depth++, cur = cur.parentElement) {
      const pcs = getComputedStyle(cur);
      if (pcs.display === 'none' || pcs.visibility === 'hidden') return false;
      if ((pcs.overflow === 'hidden' || pcs.overflowY === 'hidden') && cur.getBoundingClientRect().height < 4) {
        return false;
      }
    }
    return true;
  }

  function findSidebarElement(regex, requireVisible = true) {
    const candidates = document.querySelectorAll(
      'aside a, aside li, aside div, aside span, nav a, nav li, [class*="menu" i] li, [class*="menu" i] a, [class*="menu" i] div, [class*="menu" i] span, [class*="sidebar" i] a, [class*="sidebar" i] li, [class*="sidebar" i] div, [class*="sidebar" i] span'
    );
    let best = null;
    let bestScore = -1;
    for (const el of candidates) {
      if (el.children.length > 2) continue;
      if (requireVisible ? !isTrulyVisible(el) : el.offsetParent === null) continue;
      const text = cleanText(el.textContent);
      if (!text || text.length > 40 || !regex.test(text)) continue;
      // Prefer the innermost element so click() bubbles up through every Vue @click listener.
      let depth = 0;
      for (let p = el.parentElement; p; p = p.parentElement) depth++;
      const score = (el.children.length === 0 ? 1000 : 0) + depth;
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }
    return best;
  }

  function isLoggedInShellVisible() {
    if (isOnLoginPage()) return false;
    return Boolean(
      findSidebarElement(/^(账户及存款|賬戶及存款|Accounts?\s*(&|and)\s*Deposits?|主页|主頁|Home)$/i) ||
      findSidebarElement(/查看电子结单|查看電子結單|View\s*e-?Statement/i)
    );
  }

  function tryVueRouterPush(path) {
    try {
      const appRoot = pageWin.document.querySelector('#app') || [...pageWin.document.body.children].find((el) => el.__vue_app__);
      const router = appRoot?.__vue_app__?.config?.globalProperties?.$router;
      if (router && typeof router.push === 'function') {
        router.push(path);
        return true;
      }
    } catch (_) {
      // Ignore router access errors.
    }
    return false;
  }

  async function waitForEstatementRoute(timeoutMs = 700) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (location.pathname.includes('/estatement')) return true;
      await new Promise((r) => setTimeout(r, 80));
    }
    return location.pathname.includes('/estatement');
  }

  async function goToEstatementPage() {
    if (location.pathname.includes('/estatement')) return true;

    const estmtRe = /查看电子结单|查看電子結單|电子结单\s*[\/／]\s*通知书|電子結單\s*[\/／]\s*通知書|View\s*e-?Statement/i;
    let link = findSidebarElement(estmtRe, true);
    if (link) {
      link.click();
      if (await waitForEstatementRoute(700)) return true;
    }

    const parentMenu = findSidebarElement(/^(账户及存款|賬戶及存款|Accounts?\s*(&|and)\s*Deposits?)$/i, true);
    if (parentMenu) {
      parentMenu.click();
      for (let i = 0; i < 15; i++) {
        await new Promise((r) => setTimeout(r, 100));
        link = findSidebarElement(estmtRe, true);
        if (link) {
          link.click();
          if (await waitForEstatementRoute(700)) return true;
          break;
        }
      }
    }

    // Fallback 1: Vue 3 router push (no full reload).
    const targetUrl = `/ibanking/accounts/estatement?timestamp=${Date.now()}`;
    if (tryVueRouterPush(`/accounts/estatement?timestamp=${Date.now()}`)) {
      if (await waitForEstatementRoute(700)) return true;
    }
    if (tryVueRouterPush(targetUrl)) {
      if (await waitForEstatementRoute(700)) return true;
    }

    // Fallback 2: direct URL navigation.
    pageWin.location.assign(targetUrl);
    return true;
  }

  function syncQuickShortcut() {
    if (isOnLoginPage() || isOnEstatementPage() || !isLoggedInShellVisible()) {
      if (floatShortcutEl?.isConnected) {
        floatShortcutEl.remove();
      }
      return;
    }

    injectStyles();
    if (!floatShortcutEl) {
      floatShortcutEl = document.createElement('div');
      floatShortcutEl.id = FLOAT_ID;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '直达电子结单';
      btn.title = '一键跳转到电子结单/通知书页面';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = '跳转中…';
        try {
          await goToEstatementPage();
        } finally {
          btn.disabled = false;
          btn.textContent = '直达电子结单';
        }
      });
      floatShortcutEl.append(btn);
    }

    if (!floatShortcutEl.isConnected && document.body) {
      document.body.append(floatShortcutEl);
    }

    if (isAutoJumpEnabled() && !autoJumpInFlight) {
      let alreadyJumped = false;
      try {
        alreadyJumped = sessionStorage.getItem(SESSION_AUTO_JUMPED) === '1';
      } catch (_) {
        alreadyJumped = false;
      }
      if (!alreadyJumped) {
        autoJumpInFlight = true;
        try {
          sessionStorage.setItem(SESSION_AUTO_JUMPED, '1');
        } catch (_) {
          // Ignore storage errors.
        }
        goToEstatementPage().finally(() => {
          autoJumpInFlight = false;
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Toolbar & UI controller
  // ---------------------------------------------------------------------------
  let activeTask = null; // 'selected' | 'allPeriods' | 'latest' | 'allCardsMissing' | null
  let abortController = null;
  let ui = null;
  let uploadedIndex = null;
  let cardsSyncState = 'idle'; // 'idle' | 'syncing' | 'ok' | 'auth' | 'error'
  let cardsInitialSyncDone = false;
  let currentPushStats = null;

  async function recordPushResult(pushRes) {
    if (!pushRes || pushRes.skipped) return pushRes;
    if (currentPushStats) {
      if (pushRes.ok) {
        currentPushStats.imported += pushRes.imported || 0;
        currentPushStats.updated += pushRes.updated || 0;
      } else if (pushRes.authRequired) {
        currentPushStats.authRequired = true;
      } else {
        currentPushStats.failed += 1;
      }
    }
    if (pushRes.authRequired) {
      cardsSyncState = 'auth';
      updateCardsButton();
    }
    return pushRes;
  }

  function updateCardsButton() {
    if (!ui?.btnCards) return;
    const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
    if (ui.autoPushLabel) {
      ui.autoPushLabel.style.display = siteUrl ? '' : 'none';
      if (ui.autoPushCb) ui.autoPushCb.checked = isAutoPushEnabled();
    }
    ui.btnCards.classList.remove('is-warn');
    if (!siteUrl) {
      ui.btnCards.textContent = '关联账单站';
      ui.btnCards.title = '配置个人账单站地址，自动标出已入库结单并只勾选未上传项';
      return;
    }
    if (cardsSyncState === 'syncing') {
      ui.btnCards.textContent = '同步中…';
      ui.btnCards.title = `正在读取 ${siteUrl}`;
    } else if (cardsSyncState === 'auth') {
      ui.btnCards.textContent = '账单站未登录';
      ui.btnCards.classList.add('is-warn');
      ui.btnCards.title = `点击重试同步；如仍未登录将打开 ${siteUrl}（按住 Option/Alt 点击修改地址）`;
    } else if (cardsSyncState === 'error') {
      ui.btnCards.textContent = '账单站重试';
      ui.btnCards.classList.add('is-warn');
      ui.btnCards.title = `读取 ${siteUrl} 失败，点击重试（按住 Option/Alt 点击修改地址）`;
    } else {
      const { items } = readTableItems(findActiveStatementTable());
      const matched = items.filter((it) => it.tr.dataset.cncbiDlUploaded === '1').length;
      ui.btnCards.textContent = matched > 0 ? `已入库 ${matched} ↻` : '账单站 ↻';
      ui.btnCards.title = `已关联 ${siteUrl}（点击刷新；按住 Option/Alt 点击修改地址）`;
    }
  }

  async function syncCardsSite({ manual = false, openOnAuth = false } = {}) {
    const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
    if (!siteUrl) {
      uploadedIndex = null;
      cardsSyncState = 'idle';
      updateCardsButton();
      return { ok: false, reason: 'unconfigured' };
    }
    cardsSyncState = 'syncing';
    updateCardsButton();
    const res = await fetchCardsUploadedIndex(siteUrl);
    if (res.ok) {
      uploadedIndex = res.index;
      cardsSyncState = 'ok';
      const found = findActiveStatementTable();
      if (found) {
        for (const it of readTableItems(found).items) {
          delete it.tr.dataset.cncbiDlUploadApplied;
        }
        decorateRows(found);
      } else {
        updateCardsButton();
      }
      syncUI();
      if (manual && ui && !activeTask) {
        const { items } = readTableItems(findActiveStatementTable());
        const matched = items.filter((it) => it.tr.dataset.cncbiDlUploaded === '1').length;
        const hasTrackedDigit = items.some((it) => {
          const d = extractLast4Digits(it.prefix);
          return Boolean(d && res.index.digitsSet.has(d));
        });
        ui.statusText.className = 'cncbi-dl-status is-done';
        if (matched > 0) {
          ui.statusText.textContent = `已同步（站内 ${res.index.count} 份）：本页命中 ${matched} 份已入库`;
        } else if (hasTrackedDigit) {
          ui.statusText.textContent = `已同步（站内 ${res.index.count} 份）：本页暂无已入库结单`;
        } else {
          ui.statusText.textContent = `已同步（站内 ${res.index.count} 份）：当前列表账户不在账单站中`;
        }
      }
      return res;
    }
    if (res.authRequired) {
      uploadedIndex = null;
      cardsSyncState = 'auth';
      updateCardsButton();
      if (openOnAuth) {
        pageWin.open(`${siteUrl}/`, '_blank');
      }
      if (manual && ui && !activeTask) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = openOnAuth
          ? '账单站未登录，已打开登录页，登录后回来再点一次'
          : '账单站未登录，点按钮打开登录页';
      }
      return res;
    }
    uploadedIndex = null;
    cardsSyncState = 'error';
    updateCardsButton();
    if (manual && ui && !activeTask) {
      ui.statusText.className = 'cncbi-dl-status is-error';
      ui.statusText.textContent = `账单站同步失败：${res.reason || '未知错误'}`;
    }
    return res;
  }

  function promptConfigureCardsSite() {
    const current = gmGet(GM_CARDS_SITE_URL, '');
    const input = pageWin.prompt('输入你的账单站地址（如 https://cards.example.com），留空清除关联：', current);
    if (input === null) return;
    const normalized = normalizeCardsSiteUrl(input);
    if (input.trim() && !normalized) {
      if (ui) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = '网址格式无效';
      }
      return;
    }
    gmSet(GM_CARDS_SITE_URL, normalized);
    if (!normalized) {
      uploadedIndex = null;
      cardsSyncState = 'idle';
      const found = findActiveStatementTable();
      if (found) {
        for (const it of readTableItems(found).items) {
          if (it.tr.dataset.cncbiDlUploaded === '1') {
            it.tr.dataset.cncbiDlUploaded = '0';
            delete it.tr.dataset.cncbiDlUploadApplied;
            if (it.checkbox) it.checkbox.checked = true;
            if (it.statusEl?.classList.contains('is-uploaded')) setRowStatus(it, '', '');
          }
        }
      }
      updateCardsButton();
      syncUI();
      return;
    }
    syncCardsSite({ manual: true });
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('设置账单站地址', promptConfigureCardsSite);
  }

  function buildToolbar() {
    injectStyles();
    const bar = document.createElement('div');
    bar.id = BAR_ID;

    const btnSelected = document.createElement('button');
    btnSelected.type = 'button';
    btnSelected.className = 'cncbi-dl-btn';

    const btnAllCardsMissing = document.createElement('button');
    btnAllCardsMissing.type = 'button';
    btnAllCardsMissing.className = 'cncbi-dl-link';
    btnAllCardsMissing.textContent = '全部卡未上传';
    btnAllCardsMissing.title = '自动点进总览页每张信用卡的「以往结单」，按年份跳过已入库项，一次性下载所有未上传结单';

    const btnAllPeriods = document.createElement('button');
    btnAllPeriods.type = 'button';
    btnAllPeriods.className = 'cncbi-dl-link';
    btnAllPeriods.textContent = '下载全部年份';
    btnAllPeriods.title = '自动按年份遍历「选择时段」里的历史年份（跳过最近几个月）并下载';

    const btnLatest = document.createElement('button');
    btnLatest.type = 'button';
    btnLatest.className = 'cncbi-dl-link';

    const sep = document.createElement('span');
    sep.className = 'cncbi-dl-sep';

    const btnAll = document.createElement('button');
    btnAll.type = 'button';
    btnAll.className = 'cncbi-dl-link';
    btnAll.textContent = '全选';

    const btnNone = document.createElement('button');
    btnNone.type = 'button';
    btnNone.className = 'cncbi-dl-link';
    btnNone.textContent = '清空';

    const btnRetry = document.createElement('button');
    btnRetry.type = 'button';
    btnRetry.className = 'cncbi-dl-link';
    btnRetry.textContent = '仅选失败项';
    btnRetry.style.display = 'none';

    const sep2 = document.createElement('span');
    sep2.className = 'cncbi-dl-sep';

    const btnCards = document.createElement('button');
    btnCards.type = 'button';
    btnCards.className = 'cncbi-dl-link';

    const autoPushLabel = document.createElement('label');
    autoPushLabel.className = 'cncbi-dl-opt';
    autoPushLabel.title = '下载 PDF 的同时自动推送解析入库到关联的个人账单站（复用浏览器登录态）';
    const autoPushCb = document.createElement('input');
    autoPushCb.type = 'checkbox';
    autoPushCb.checked = isAutoPushEnabled();
    autoPushCb.addEventListener('change', () => setAutoPushEnabled(autoPushCb.checked));
    autoPushLabel.append(autoPushCb, document.createTextNode('自动推送'));

    const autoJumpLabel = document.createElement('label');
    autoJumpLabel.className = 'cncbi-dl-opt';
    autoJumpLabel.title = '每次登录信银网银后自动跳转到电子结单页（单次会话仅自动跳一次）';
    const autoJumpCb = document.createElement('input');
    autoJumpCb.type = 'checkbox';
    autoJumpCb.checked = isAutoJumpEnabled();
    autoJumpCb.addEventListener('change', () => setAutoJumpEnabled(autoJumpCb.checked));
    autoJumpLabel.append(autoJumpCb, document.createTextNode('登录后直达'));

    const statusText = document.createElement('span');
    statusText.className = 'cncbi-dl-status';

    bar.append(
      btnSelected,
      btnAllCardsMissing,
      btnAllPeriods,
      btnLatest,
      sep,
      btnAll,
      btnNone,
      btnRetry,
      sep2,
      btnCards,
      autoPushLabel,
      autoJumpLabel,
      statusText
    );

    const actionButtons = [
      { key: 'selected', el: btnSelected },
      { key: 'allCardsMissing', el: btnAllCardsMissing },
      { key: 'allPeriods', el: btnAllPeriods },
      { key: 'latest', el: btnLatest },
    ];

    ui = {
      bar,
      btnSelected,
      btnAllCardsMissing,
      btnAllPeriods,
      btnLatest,
      btnAll,
      btnNone,
      btnRetry,
      btnCards,
      autoPushLabel,
      autoPushCb,
      autoJumpCb,
      statusText,
      actionButtons,
    };

    btnCards.addEventListener('click', (e) => {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl || e.altKey) {
        promptConfigureCardsSite();
        return;
      }
      if (cardsSyncState === 'auth') {
        syncCardsSite({ manual: true, openOnAuth: true });
        return;
      }
      syncCardsSite({ manual: true });
    });

    btnAll.addEventListener('click', () => {
      const { items } = readTableItems(findActiveStatementTable());
      for (const it of items) {
        if (it.checkbox) it.checkbox.checked = true;
      }
      syncUI();
    });

    btnNone.addEventListener('click', () => {
      const { items } = readTableItems(findActiveStatementTable());
      for (const it of items) {
        if (it.checkbox) it.checkbox.checked = false;
      }
      syncUI();
    });

    btnRetry.addEventListener('click', () => {
      const { items } = readTableItems(findActiveStatementTable());
      for (const it of items) {
        if (it.checkbox) it.checkbox.checked = it.tr.dataset.cncbiDlFailed === '1';
      }
      syncUI();
    });

    btnSelected.addEventListener('click', handleDownloadSelected);
    btnAllCardsMissing.addEventListener('click', handleDownloadAllCardsMissing);
    btnAllPeriods.addEventListener('click', handleDownloadAllPeriods);
    btnLatest.addEventListener('click', handleDownloadLatest);

    return ui;
  }

  function decorateRows(found) {
    const { items } = readTableItems(found);
    const alloc = createFilenameAllocator();

    for (const it of items) {
      const filename = alloc(it.prefix, it.dateStr);
      const itemKey = `${it.mode}|${it.prefix}|${it.dateStr}`;
      const isReusedNode = Boolean(it.tr.dataset.cncbiDlItemKey && it.tr.dataset.cncbiDlItemKey !== itemKey);
      it.tr.dataset.cncbiDlItemKey = itemKey;
      it.tr.dataset.cncbiDlFilename = filename;

      if (!it.checkbox && it.anchorCell) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        cb.className = 'cncbi-dl-cb';
        cb.title = filename;
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', syncUI);
        it.anchorCell.prepend(cb);
      } else if (it.checkbox) {
        it.checkbox.title = filename;
        if (isReusedNode) it.checkbox.checked = true;
      }

      if (!it.statusEl && it.anchorCell) {
        const tag = document.createElement('span');
        tag.className = 'cncbi-dl-tag';
        it.anchorCell.append(tag);
      } else if (isReusedNode) {
        setRowStatus(it, '', '');
      }

      if (isReusedNode) {
        delete it.tr.dataset.cncbiDlUploadApplied;
        it.tr.dataset.cncbiDlUploaded = '0';
        it.tr.dataset.cncbiDlFailed = '0';
      }

      if (uploadedIndex) {
        const uploaded = isUploadedInIndex(uploadedIndex, it.prefix, it.dateStr);
        const wasUploaded = it.tr.dataset.cncbiDlUploaded === '1';
        it.tr.dataset.cncbiDlUploaded = uploaded ? '1' : '0';
        if (uploaded && it.tr.dataset.cncbiDlUploadApplied !== itemKey) {
          it.tr.dataset.cncbiDlUploadApplied = itemKey;
          const cb = it.anchorCell?.querySelector(':scope > .cncbi-dl-cb');
          if (cb) cb.checked = false;
          const tag = it.anchorCell?.querySelector(':scope > .cncbi-dl-tag');
          if (tag && (!tag.textContent || tag.classList.contains('is-uploaded'))) {
            setRowStatus(it, 'uploaded', '已入库', '账单站中已存在');
          }
        } else if (!uploaded && wasUploaded) {
          delete it.tr.dataset.cncbiDlUploadApplied;
          const tag = it.anchorCell?.querySelector(':scope > .cncbi-dl-tag');
          if (tag?.classList.contains('is-uploaded')) {
            setRowStatus(it, '', '');
            const cb = it.anchorCell?.querySelector(':scope > .cncbi-dl-cb');
            if (cb) cb.checked = true;
          }
        }
      }
    }
    updateCardsButton();
  }

  function syncUI() {
    if (!ui) return;
    const running = activeTask !== null;
    const found = findActiveStatementTable();
    const { mode, items } = readTableItems(found);
    const selectedCount = items.filter((it) => it.checkbox?.checked).length;
    const failedCount = items.filter((it) => it.tr.dataset.cncbiDlFailed === '1').length;
    const hasPeriodPicker = mode === 'history' && Boolean(findPeriodDropdownTrigger());
    const hasCardPastLinks = mode === 'overview' && items.some((it) => it.pastEl && isCreditCardLabel(it.prefix, uploadedIndex));

    if (mode === 'overview') {
      ui.btnSelected.textContent = activeTask === 'selected' ? '停止' : `下载全部账户最新 (${selectedCount})`;
      ui.btnAllPeriods.style.display = 'none';
      ui.btnLatest.style.display = 'none';
    } else {
      ui.btnSelected.textContent = activeTask === 'selected' ? '停止' : `批量下载 (${selectedCount})`;
      ui.btnAllPeriods.textContent = activeTask === 'allPeriods' ? '停止' : '下载全部年份';
      ui.btnAllPeriods.style.display = (activeTask === 'allPeriods' || hasPeriodPicker) ? '' : 'none';
      const latestLabel = items.length > 0 ? `下载最新 (${items[0].dateStr})` : '下载最新';
      ui.btnLatest.textContent = activeTask === 'latest' ? '停止' : latestLabel;
      ui.btnLatest.style.display = '';
    }
    ui.btnAllCardsMissing.textContent = activeTask === 'allCardsMissing' ? '停止' : '全部卡未上传';
    ui.btnAllCardsMissing.style.display = (activeTask === 'allCardsMissing' || hasCardPastLinks) ? '' : 'none';

    for (const { key, el } of ui.actionButtons) {
      const isCurrent = activeTask === key;
      el.classList.toggle('is-stop', isCurrent);
      if (running) {
        el.disabled = !isCurrent;
      } else {
        if (key === 'selected') el.disabled = selectedCount === 0;
        else if (key === 'latest') el.disabled = items.length === 0;
        else el.disabled = false;
      }
    }

    ui.btnAll.disabled = running || items.length === 0;
    ui.btnNone.disabled = running || items.length === 0;
    ui.btnRetry.disabled = running;
    if (ui.btnCards) ui.btnCards.disabled = running;
    if (ui.autoPushCb) ui.autoPushCb.disabled = running;
    ui.btnRetry.style.display = failedCount > 0 ? '' : 'none';

    for (const it of items) {
      if (it.checkbox) it.checkbox.disabled = running;
    }
  }

  function mountIfNeeded() {
    syncQuickShortcut();

    if (!isOnEstatementPage()) {
      if (ui && ui.bar.isConnected && !activeTask) {
        ui.bar.remove();
      }
      return;
    }

    const found = findActiveStatementTable();
    if (!found || !found.table.parentElement) return;

    if (!ui) {
      buildToolbar();
      updateCardsButton();
    }

    if (!cardsInitialSyncDone) {
      cardsInitialSyncDone = true;
      syncCardsSite();
    }

    if (!ui.bar.isConnected || ui.bar.nextElementSibling !== found.table) {
      if (!activeTask || !ui.bar.isConnected) {
        found.table.before(ui.bar);
      }
    }

    if (!activeTask) {
      decorateRows(found);
    }
    syncUI();
  }

  async function runTask(taskKey, executor) {
    if (activeTask === taskKey) {
      abortController?.abort();
      return;
    }
    if (activeTask !== null) return;

    activeTask = taskKey;
    abortController = new AbortController();
    const { signal } = abortController;
    currentPushStats = { imported: 0, updated: 0, failed: 0, authRequired: false };
    ui.statusText.className = 'cncbi-dl-status';
    syncUI();

    try {
      await executor(signal);
    } finally {
      const pushStats = currentPushStats;
      currentPushStats = null;
      if (ui?.statusText?.textContent && pushStats) {
        ui.statusText.textContent = appendPushSummary(ui.statusText.textContent, pushStats);
      }
      activeTask = null;
      abortController = null;
      const found = findActiveStatementTable();
      if (found) decorateRows(found);
      syncUI();
      if (pushStats && (pushStats.imported > 0 || pushStats.updated > 0)) {
        void syncCardsSite();
      }
    }
  }

  function handleDownloadSelected() {
    const found = findActiveStatementTable();
    const { items } = readTableItems(found);
    const queue = items.filter((it) => it.checkbox?.checked);
    if (activeTask === null && queue.length === 0) return;

    runTask('selected', async (signal) => {
      const alloc = createFilenameAllocator();
      let doneCount = 0;
      let failCount = 0;
      let consecutiveErrors = 0;
      let stoppedEarlyReason = '';

      for (let i = 0; i < queue.length; i++) {
        if (signal.aborted) break;
        const item = queue[i];
        const filename = item.tr.dataset.cncbiDlFilename || alloc(item.prefix, item.dateStr);
        item.tr.dataset.cncbiDlFailed = '0';
        setRowStatus(item, 'loading', '下载中…');
        ui.statusText.textContent = `${i + 1}/${queue.length} · ${item.dateStr}`;

        try {
          const dlRes = await downloadItemPdf(item, filename, signal);
          doneCount++;
          consecutiveErrors = 0;
          if (item.checkbox) item.checkbox.checked = false;
          const stInfo = formatPushRowStatus(dlRes?.pushRes, filename);
          setRowStatus(item, stInfo.state, stInfo.text, stInfo.title);
        } catch (err) {
          if (err.name === 'AbortError') {
            setRowStatus(item, '', '');
            break;
          }
          failCount++;
          consecutiveErrors++;
          item.tr.dataset.cncbiDlFailed = '1';
          const reason = err?.message || '下载失败';
          setRowStatus(item, 'err', `失败：${reason}`, reason);
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
            break;
          }
        }

        if (i < queue.length - 1 && !signal.aborted) {
          try {
            await sleep(DOWNLOAD_DELAY_MS, signal);
          } catch (err) {
            if (err.name === 'AbortError') break;
          }
        }
      }

      if (stoppedEarlyReason) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount}）`;
      } else if (signal.aborted) {
        ui.statusText.className = 'cncbi-dl-status';
        ui.statusText.textContent = `已停止（已保存 ${doneCount}/${queue.length}）`;
      } else if (failCount > 0) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = `完成 ${doneCount}/${queue.length}，失败 ${failCount}`;
      } else {
        ui.statusText.className = 'cncbi-dl-status is-done';
        ui.statusText.textContent = `全部完成 ${doneCount}/${queue.length}`;
      }
    });
  }

  function handleDownloadLatest() {
    const found = findActiveStatementTable();
    const { items } = readTableItems(found);
    if (activeTask === null && items.length === 0) return;

    runTask('latest', async (signal) => {
      const latest = readTableItems(findActiveStatementTable()).items[0];
      if (!latest) return;

      const filename = latest.tr.dataset.cncbiDlFilename
        || createFilenameAllocator()(latest.prefix, latest.dateStr);
      latest.tr.dataset.cncbiDlFailed = '0';
      setRowStatus(latest, 'loading', '下载中…');
      ui.statusText.textContent = `下载最新 ${latest.dateStr}…`;

      try {
        const dlRes = await downloadItemPdf(latest, filename, signal);
        const stInfo = formatPushRowStatus(dlRes?.pushRes, filename);
        setRowStatus(latest, stInfo.state, stInfo.text, stInfo.title);
        ui.statusText.className = 'cncbi-dl-status is-done';
        ui.statusText.textContent = `已保存最新 ${latest.dateStr}`;
      } catch (err) {
        if (err.name === 'AbortError') {
          setRowStatus(latest, '', '');
          ui.statusText.textContent = '已停止';
        } else {
          const reason = err?.message || '下载失败';
          latest.tr.dataset.cncbiDlFailed = '1';
          setRowStatus(latest, 'err', `失败：${reason}`, reason);
          ui.statusText.className = 'cncbi-dl-status is-error';
          ui.statusText.textContent = `下载最新失败：${reason}`;
        }
      }
    });
  }

  function handleDownloadAllPeriods() {
    runTask('allPeriods', async (signal) => {
      const trigger = findPeriodDropdownTrigger();
      if (!trigger) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = '未找到「选择时段」下拉框';
        return;
      }

      const origPeriod = getCurrentPeriodText(trigger);
      const alloc = createFilenameAllocator();
      const seenKeys = new Set();
      const periodsWithData = [];
      let planMode = 'years';
      let doneCount = 0;
      let skipUploaded = 0;
      let failCount = 0;
      let consecutiveErrors = 0;
      let consecutiveEmpty = 0;
      let hasFoundAnyData = false;
      let stoppedEarlyReason = '';

      try {
        ui.statusText.textContent = '读取年份选项…';
        const rawLabels = await readAllPeriodLabels(trigger, signal);
        if (rawLabels.length === 0) {
          throw new Error('未读取到时段选项');
        }

        const plan = selectOptimalPeriodLabels(rawLabels);
        planMode = plan.mode;
        const ordered = [...plan.labels];
        if (planMode === 'periods' && origPeriod) {
          const idx = ordered.indexOf(origPeriod);
          if (idx > 0) {
            ordered.splice(idx, 1);
            ordered.unshift(origPeriod);
          }
        }

        for (const label of ordered) {
          if (signal.aborted || stoppedEarlyReason) break;
          const liveTrigger = findPeriodDropdownTrigger();
          if (liveTrigger && getCurrentPeriodText(liveTrigger) !== label) {
            ui.statusText.textContent = `切换到 ${label}…`;
            const ok = await selectPeriodByLabel(liveTrigger, label, signal);
            if (!ok) continue;
          }

          const found = findActiveStatementTable();
          if (found) decorateRows(found);
          const { items } = readTableItems(found);

          if (items.length === 0) {
            if (planMode === 'years') {
              consecutiveEmpty++;
              if (hasFoundAnyData && consecutiveEmpty >= MAX_CONSECUTIVE_EMPTY_YEARS) {
                break;
              }
            }
            continue;
          }

          const targetYear = planMode === 'years' ? extractPeriodYear(label) : null;
          if (targetYear && !listMatchesYear(items, targetYear)) {
            continue;
          }

          hasFoundAnyData = true;
          consecutiveEmpty = 0;
          periodsWithData.push(label);

          for (let i = 0; i < items.length; i++) {
            if (signal.aborted) break;
            const item = items[i];
            if (seenKeys.has(item.dedupeKey)) continue;
            seenKeys.add(item.dedupeKey);

            if (uploadedIndex && isUploadedInIndex(uploadedIndex, item.prefix, item.dateStr)) {
              skipUploaded++;
              if (item.checkbox) item.checkbox.checked = false;
              setRowStatus(item, 'uploaded', '已入库', '账单站中已存在');
              continue;
            }

            const filename = alloc(item.prefix, item.dateStr);
            setRowStatus(item, 'loading', '下载中…');
            ui.statusText.textContent = `${label} · ${i + 1}/${items.length} · ${item.dateStr}`;

            try {
              const dlRes = await downloadItemPdf(item, filename, signal);
              doneCount++;
              consecutiveErrors = 0;
              if (item.checkbox) item.checkbox.checked = false;
              const stInfo = formatPushRowStatus(dlRes?.pushRes, filename);
              setRowStatus(item, stInfo.state, stInfo.text, stInfo.title);
            } catch (err) {
              if (err.name === 'AbortError') {
                setRowStatus(item, '', '');
                break;
              }
              failCount++;
              consecutiveErrors++;
              const reason = err?.message || '下载失败';
              setRowStatus(item, 'err', `失败：${reason}`, reason);
              if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
                break;
              }
            }

            if (!signal.aborted) {
              try {
                await sleep(DOWNLOAD_DELAY_MS, signal);
              } catch (err) {
                if (err.name === 'AbortError') break;
              }
            }
          }
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          stoppedEarlyReason = err?.message || '跨年下载失败';
        }
      } finally {
        const liveTrigger = findPeriodDropdownTrigger();
        if (origPeriod && liveTrigger && getCurrentPeriodText(liveTrigger) !== origPeriod) {
          try {
            await selectPeriodByLabel(liveTrigger, origPeriod);
          } catch (_) {
            // Best-effort restore.
          }
        }
      }

      const scopeSummary = planMode === 'years'
        ? formatYearsSummary(periodsWithData)
        : `${periodsWithData.length} 个时段`;
      const skipTag = skipUploaded > 0 ? `，已入库跳过 ${skipUploaded}` : '';
      if (stoppedEarlyReason) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount} 份${skipTag}）`;
      } else if (signal.aborted) {
        ui.statusText.className = 'cncbi-dl-status';
        ui.statusText.textContent = `已停止（已保存 ${doneCount} 份${skipTag}）`;
      } else if (failCount > 0) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = `${scopeSummary}：完成 ${doneCount} 份，失败 ${failCount}${skipTag}`;
      } else if (doneCount === 0 && skipUploaded > 0) {
        ui.statusText.className = 'cncbi-dl-status is-done';
        ui.statusText.textContent = `无需下载（${scopeSummary} 共 ${skipUploaded} 份均已入库）`;
      } else {
        ui.statusText.className = 'cncbi-dl-status is-done';
        ui.statusText.textContent = `全部完成 ${doneCount} 份（${scopeSummary}${skipTag}）`;
      }
    });
  }

  function findBackToOverviewButton() {
    const candidates = [...document.querySelectorAll('a, button, div, span')].filter((el) => {
      if (el.offsetParent === null || el.children.length > 2) return false;
      if (el.closest(`#${BAR_ID}, #${FLOAT_ID}, table, aside, nav`)) return false;
      const text = cleanText(el.textContent);
      return /^[<＜‹←]?\s*(返回|Back)$/i.test(text);
    });
    let best = null;
    let bestScore = -1;
    for (const el of candidates) {
      let depth = 0;
      for (let p = el.parentElement; p; p = p.parentElement) depth++;
      const score = (el.children.length === 0 ? 1000 : 0) + depth;
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }
    return best;
  }

  function handleDownloadAllCardsMissing() {
    runTask('allCardsMissing', async (signal) => {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = '请先点「关联账单站」配置地址，再下载全部卡未上传';
        return;
      }

      ui.statusText.textContent = '同步账单站状态…';
      const syncRes = await syncCardsSite();
      if (!syncRes?.ok || !uploadedIndex) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = syncRes?.authRequired
          ? '账单站未登录，请先点「账单站未登录」完成登录'
          : `无法读取账单站（${syncRes?.reason || '连接失败'}）`;
        return;
      }

      const startTable = findActiveStatementTable();
      const { mode, items: overviewItems } = readTableItems(startTable);
      if (mode !== 'overview') {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = '请在「查阅电子结单」总览页点击此按钮';
        return;
      }

      const targetPrefixes = overviewItems
        .filter((it) => it.pastEl && isCreditCardLabel(it.prefix, uploadedIndex))
        .map((it) => it.prefix);

      if (targetPrefixes.length === 0) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = '总览页未找到可展开以往结单的信用卡';
        return;
      }

      const alloc = createFilenameAllocator();
      const seenKeys = new Set();
      let doneCount = 0;
      let skipUploaded = 0;
      let failCount = 0;
      let consecutiveErrors = 0;
      let stoppedEarlyReason = '';

      try {
        for (let ci = 0; ci < targetPrefixes.length; ci++) {
          if (signal.aborted || stoppedEarlyReason) break;
          const cardPrefix = targetPrefixes[ci];
          const digits = extractLast4Digits(cardPrefix);
          const shortCard = digits ? `*${digits}` : cardPrefix.slice(0, 14);

          const curOverview = findActiveStatementTable();
          const row = readTableItems(curOverview).items.find((it) => it.prefix === cardPrefix && it.pastEl);
          if (!row) continue;

          runtime.lastClickedAccountLabel = cardPrefix;
          savePersistedAccountLabel(cardPrefix);
          ui.statusText.textContent = `卡 ${ci + 1}/${targetPrefixes.length} (${shortCard}) · 进入以往结单…`;
          const prevSeq = runtime.listSeq;
          row.pastEl.click();

          await waitForListXhr(prevSeq, LIST_LOAD_TIMEOUT_MS, signal);
          const entered = await waitForCondition(
            () => findActiveStatementTable()?.schema?.mode === 'history',
            LIST_LOAD_TIMEOUT_MS,
            signal
          );
          if (!entered) {
            stoppedEarlyReason = `未能进入 ${shortCard} 的以往结单页`;
            break;
          }
          await sleep(300, signal);

          const trigger = findPeriodDropdownTrigger();
          let orderedLabels = [''];
          let planMode = 'years';
          if (trigger) {
            const rawLabels = await readAllPeriodLabels(trigger, signal);
            if (rawLabels.length > 0) {
              const plan = selectOptimalPeriodLabels(rawLabels);
              planMode = plan.mode;
              orderedLabels = [...plan.labels];
            }
          }

          let hasFoundCardData = false;
          let consecutiveEmpty = 0;

          for (const label of orderedLabels) {
            if (signal.aborted || stoppedEarlyReason) break;
            if (label) {
              const liveTrigger = findPeriodDropdownTrigger();
              if (liveTrigger && getCurrentPeriodText(liveTrigger) !== label) {
                ui.statusText.textContent = `卡 ${ci + 1}/${targetPrefixes.length} (${shortCard}) · 切换到 ${label}…`;
                const ok = await selectPeriodByLabel(liveTrigger, label, signal);
                if (!ok) continue;
              }
            }

            const histFound = findActiveStatementTable();
            if (histFound) decorateRows(histFound);
            const { items } = readTableItems(histFound);

            if (items.length === 0) {
              if (planMode === 'years') {
                consecutiveEmpty++;
                if ((hasFoundCardData && consecutiveEmpty >= MAX_CONSECUTIVE_EMPTY_YEARS) || (!hasFoundCardData && consecutiveEmpty >= 3)) {
                  break;
                }
              }
              continue;
            }

            const targetYear = planMode === 'years' ? extractPeriodYear(label) : null;
            if (targetYear && !listMatchesYear(items, targetYear)) {
              continue;
            }

            hasFoundCardData = true;
            consecutiveEmpty = 0;

            for (let i = 0; i < items.length; i++) {
              if (signal.aborted || stoppedEarlyReason) break;
              const item = items[i];
              if (seenKeys.has(item.dedupeKey)) continue;
              seenKeys.add(item.dedupeKey);

              if (isUploadedInIndex(uploadedIndex, item.prefix, item.dateStr)) {
                skipUploaded++;
                if (item.checkbox) item.checkbox.checked = false;
                setRowStatus(item, 'uploaded', '已入库', '账单站中已存在');
                continue;
              }

              const filename = alloc(item.prefix, item.dateStr);
              setRowStatus(item, 'loading', '下载中…');
              ui.statusText.textContent = `卡 ${ci + 1}/${targetPrefixes.length} (${shortCard}) · ${label || ''} · ${item.dateStr}`;

              try {
                const dlRes = await downloadItemPdf(item, filename, signal);
                doneCount++;
                consecutiveErrors = 0;
                if (item.checkbox) item.checkbox.checked = false;
                const stInfo = formatPushRowStatus(dlRes?.pushRes, filename);
                setRowStatus(item, stInfo.state, stInfo.text, stInfo.title);
              } catch (err) {
                if (err.name === 'AbortError') {
                  setRowStatus(item, '', '');
                  break;
                }
                failCount++;
                consecutiveErrors++;
                const reason = err?.message || '下载失败';
                setRowStatus(item, 'err', `失败：${reason}`, reason);
                if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                  stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
                  break;
                }
              }

              if (!signal.aborted) {
                try {
                  await sleep(DOWNLOAD_DELAY_MS, signal);
                } catch (err) {
                  if (err.name === 'AbortError') break;
                }
              }
            }
          }

          if (!signal.aborted) {
            const backBtn = findBackToOverviewButton();
            if (backBtn) {
              ui.statusText.textContent = '返回账户总览…';
              backBtn.click();
              await waitForCondition(
                () => findActiveStatementTable()?.schema?.mode === 'overview',
                LIST_LOAD_TIMEOUT_MS,
                signal
              );
              await sleep(250, signal);
            }
          }
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          stoppedEarlyReason = err?.message || '全卡扫描失败';
        }
      }

      const skipTag = skipUploaded > 0 ? `，已入库跳过 ${skipUploaded}` : '';
      if (stoppedEarlyReason) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount} 份${skipTag}）`;
      } else if (signal.aborted) {
        ui.statusText.className = 'cncbi-dl-status';
        ui.statusText.textContent = `已停止（已保存 ${doneCount} 份${skipTag}）`;
      } else if (failCount > 0) {
        ui.statusText.className = 'cncbi-dl-status is-error';
        ui.statusText.textContent = `${targetPrefixes.length} 张卡：下载 ${doneCount} 份，失败 ${failCount}${skipTag}`;
      } else if (doneCount === 0 && skipUploaded > 0) {
        ui.statusText.className = 'cncbi-dl-status is-done';
        ui.statusText.textContent = `无需下载（${targetPrefixes.length} 张卡共 ${skipUploaded} 份均已入库）`;
      } else {
        ui.statusText.className = 'cncbi-dl-status is-done';
        ui.statusText.textContent = `全卡完成：${targetPrefixes.length} 张卡共下 ${doneCount} 份${skipTag}`;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // SPA lifecycle bootstrap
  // ---------------------------------------------------------------------------
  installRuntimeHooks();
  installLoginAutofillHelpers();

  let mountTimer = null;
  function scheduleMount() {
    enhanceLoginInputs();
    clearTimeout(mountTimer);
    mountTimer = setTimeout(mountIfNeeded, 150);
  }

  const origPushState = pageWin.history.pushState;
  pageWin.history.pushState = function () {
    const res = origPushState.apply(this, arguments);
    scheduleMount();
    return res;
  };
  const origReplaceState = pageWin.history.replaceState;
  pageWin.history.replaceState = function () {
    const res = origReplaceState.apply(this, arguments);
    scheduleMount();
    return res;
  };

  function startObserver() {
    const root = document.documentElement || document.body;
    if (!root) {
      document.addEventListener('DOMContentLoaded', startObserver, { once: true });
      return;
    }
    const observer = new MutationObserver(() => {
      enhanceLoginInputs();
      clearTimeout(mountTimer);
      mountTimer = setTimeout(mountIfNeeded, 150);
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
    });
    scheduleMount();
  }

  pageWin.addEventListener('popstate', scheduleMount);
  document.addEventListener('DOMContentLoaded', scheduleMount);
  startObserver();
})();
