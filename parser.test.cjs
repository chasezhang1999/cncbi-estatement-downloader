const assert = require('node:assert/strict');
const test = require('node:test');
const {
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
} = require('./cncbi-estatement-downloader.user.js');

test('parseDateLabel handles DD/MM/YYYY and Chinese dates', () => {
  assert.equal(parseDateLabel('31/10/2026'), '2026-10-31');
  assert.equal(parseDateLabel('05/11/2026'), '2026-11-05');
  assert.equal(parseDateLabel('31/10/2026已保存'), '2026-10-31');
  assert.equal(parseDateLabel('2026-10-31'), '2026-10-31');
  assert.equal(parseDateLabel('2026年10月31日'), '2026-10-31');
});

test('extractHistoryAccountTitle parses past statements heading across locales and strips trailing clutter', () => {
  assert.equal(extractHistoryAccountTitle('以往结单: 综合月结单'), '综合月结单');
  assert.equal(extractHistoryAccountTitle('以往结单: 综合月结单选择时段最近三个月20262025'), '综合月结单');
  assert.equal(extractHistoryAccountTitle('以往結單：大灣區雙幣信用卡'), '大灣區雙幣信用卡');
  assert.equal(extractHistoryAccountTitle('Past Statements: Consolidated Statement'), 'Consolidated Statement');
  assert.equal(extractHistoryAccountTitle('个人账户'), '');
});

test('listMatchesYear guards against stale rows after switching year', () => {
  assert.equal(listMatchesYear([{ dateStr: '2025-12-31' }], '2025'), true);
  assert.equal(listMatchesYear([{ dateStr: '2026-10-31' }], '2025'), false);
  assert.equal(listMatchesYear([], '2024'), true);
});

test('detectTableSchema distinguishes overview table vs history table', () => {
  const overview = detectTableSchema([
    '结单类别', '结单日期', '结单状况', '最新结单', '重要通知', '推广优惠', '以往结单',
  ]);
  assert.deepEqual(overview, {
    mode: 'overview',
    categoryCol: 0,
    dateCol: 1,
    actionCol: 3,
    pastCol: 6,
  });

  const history = detectTableSchema([
    '结单日期', '结单状况', '电子结单', '重要通知', '推广优惠',
  ]);
  assert.deepEqual(history, {
    mode: 'history',
    categoryCol: -1,
    dateCol: 0,
    actionCol: 2,
    pastCol: -1,
  });

  assert.equal(detectTableSchema(['主页', '设置']), null);
});

test('isStatementUrl matches CNCBI GetStatement.aspx URLs', () => {
  assert.equal(
    isStatementUrl('https://ibanking.cncbinternational.com/eStatement/GetStatement.aspx?token=abc&sessionId=123'),
    true
  );
  assert.equal(isStatementUrl('https://ibanking.cncbinternational.com/ibanking/home'), false);
});

test('createFilenameAllocator builds clean names and deduplicates collisions', () => {
  const next = createFilenameAllocator();
  assert.equal(next('综合月结单', '2026-10-31'), '综合月结单_2026-10-31.pdf');
  assert.equal(next('综合月结单', '2026-10-31'), '综合月结单_2026-10-31_2.pdf');
  assert.equal(next('大湾区双币信用卡 - 6243****', '2026-11-05'), '大湾区双币信用卡 - 6243_2026-11-05.pdf');
});

test('isPdfBuffer verifies %PDF- header and rejects HTML', () => {
  const pdfBuf = Uint8Array.from(Buffer.from('%PDF-1.5\n...')).buffer;
  const htmlBuf = Uint8Array.from(Buffer.from('<html><body>Timeout</body></html>')).buffer;
  assert.equal(isPdfBuffer(pdfBuf), true);
  assert.equal(isPdfBuffer(htmlBuf), false);
});

test('cleanText and sanitizeFilenamePart sanitize strings', () => {
  assert.equal(cleanText('  综合\u00a0月结单 '), '综合 月结单');
  assert.equal(sanitizeFilenamePart('A/B:C*D?'), 'A-B-C-D');
});

test('classifyLoginInputs identifies CNCBI login ID and masked text-s password inputs', () => {
  assert.deepEqual(
    classifyLoginInputs([
      { type: 'text', className: '', maxLength: 15, hint: 'Login ID' },
      { type: 'text', className: 'text-s', maxLength: -1, hint: 'Password' },
    ]),
    { userIdx: 0, passIdx: 1 }
  );

  assert.deepEqual(
    classifyLoginInputs([
      { type: 'text', className: '', maxLength: 15, hint: '登入名称' },
      { type: 'text', className: 'text-s', maxLength: -1, hint: '密码' },
    ]),
    { userIdx: 0, passIdx: 1 }
  );

  assert.deepEqual(
    classifyLoginInputs([
      { type: 'text', className: '', maxLength: -1, hint: '' },
      { type: 'text', className: '', maxLength: -1, hint: '' },
    ]),
    { userIdx: 0, passIdx: 1 }
  );
});

test('selectOptimalPeriodLabels picks only explicit years newest-first and skips recent-months', () => {
  assert.equal(extractPeriodYear('2026'), '2026');
  assert.equal(extractPeriodYear('2025年'), '2025');
  assert.equal(extractPeriodYear('最近三个月'), null);

  assert.deepEqual(
    selectOptimalPeriodLabels(['最近三个月', '最近六个月', '2024', '2026', '2025', '自定义']),
    { mode: 'years', labels: ['2026', '2025', '2024'] }
  );

  assert.deepEqual(
    selectOptimalPeriodLabels(['最近三个月', '最近六个月', '自定义']),
    { mode: 'periods', labels: ['最近三个月', '最近六个月'] }
  );
});

test('formatYearsSummary formats non-empty years concisely', () => {
  assert.equal(formatYearsSummary([]), '无记录');
  assert.equal(formatYearsSummary(['2026']), '2026');
  assert.equal(formatYearsSummary(['2026年', '2025年']), '2026、2025');
  assert.equal(formatYearsSummary(['2026', '2025', '2024']), '2026–2024，共 3 年');
});

test('extractLast4Digits and normalizeCardsSiteUrl handle card numbers and site origins', () => {
  assert.equal(extractLast4Digits('信银国际大湾区双币信用卡 - 6243000000001234'), '1234');
  assert.equal(extractLast4Digits('综合月结单'), '');
  assert.equal(normalizeCardsSiteUrl('cards.example.com/app'), 'https://cards.example.com');
  assert.equal(normalizeCardsSiteUrl('javascript:alert(1)'), '');
  assert.equal(normalizeCardsSiteUrl(''), '');
});

test('buildUploadedIndex and isUploadedInIndex match card statements and ignore non-card accounts/tombstones', () => {
  const index = buildUploadedIndex({
    c1: { digits: '1234', statementDate: '2026-11-05' },
    c2: { digits: '1234', statementDate: '2026-10-05', x: 1 },
  });
  assert.equal(index.count, 1);
  assert.equal(index.digitsSet.has('1234'), true);
  assert.equal(isUploadedInIndex(index, '信银国际大湾区双币信用卡 - 6243000000001234', '2026-11-05'), true);
  assert.equal(isUploadedInIndex(index, '信银国际大湾区双币信用卡 - 6243000000001234', '2026-11-28'), true);
  assert.equal(isUploadedInIndex(index, '信银国际大湾区双币信用卡 - 6243000000001234', '2026-10-05'), false);
  assert.equal(isUploadedInIndex(index, '综合月结单', '2026-11-05'), false);
});

test('isCreditCardLabel identifies CNCBI credit cards and excludes consolidated deposit statements', () => {
  const index = buildUploadedIndex({ c1: { digits: '1234', statementDate: '2026-11-05' } });
  assert.equal(isCreditCardLabel('综合月结单', index), false);
  assert.equal(isCreditCardLabel('信银国际大湾区双币信用卡 - 6243000000001234', index), true);
  assert.equal(isCreditCardLabel('CNCBI Motion Credit Card - 5200000000009999', null), true);
});
