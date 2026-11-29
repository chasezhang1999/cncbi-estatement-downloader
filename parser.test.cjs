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
  classifyLoginInputs,
} = require('./cncbi-estatement-downloader.user.js');

test('parseDateLabel handles DD/MM/YYYY and Chinese dates', () => {
  assert.equal(parseDateLabel('31/10/2026'), '2026-10-31');
  assert.equal(parseDateLabel('05/11/2026'), '2026-11-05');
  assert.equal(parseDateLabel('31/10/2026已保存'), '2026-10-31');
  assert.equal(parseDateLabel('2026-10-31'), '2026-10-31');
  assert.equal(parseDateLabel('2026年10月31日'), '2026-10-31');
});

test('extractHistoryAccountTitle parses past statements heading across locales', () => {
  assert.equal(extractHistoryAccountTitle('以往结单: 综合月结单'), '综合月结单');
  assert.equal(extractHistoryAccountTitle('以往結單：大灣區雙幣信用卡'), '大灣區雙幣信用卡');
  assert.equal(extractHistoryAccountTitle('Past Statements: Consolidated Statement'), 'Consolidated Statement');
  assert.equal(extractHistoryAccountTitle('个人账户'), '');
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
