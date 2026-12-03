const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');

const context = vm.createContext({
  Date,
  PropertiesService: { getScriptProperties: () => ({ getProperty: () => '' }) },
  Utilities: { formatDate: d => new Date(d.getTime() + 9 * 3600000).toISOString().slice(0, 4) }
});
vm.runInContext(readFileSync(require.resolve('../src/コード.js'), 'utf8'), context);
// 引数なしの new Date() だけ 2026-12-01 にする。instanceof Date は通常の日付でも成り立つ。
class fixedDate extends Date {
  constructor(...a) { super(...(a.length ? a : ['2026-12-01T09:00:00+09:00'])); }
  static [Symbol.hasInstance](v) { return v instanceof Date; }
}
const day = d => new Date(`${d}T00:00:00+09:00`);

function sheetMock(name, rows, extra = {}) {
  return {
    name, rows, hidden: false, maxRows: Math.max(rows.length, 1) + (extra.spare ?? 5), ...extra,
    getName() { return this.name; },
    getLastRow() {
      let n = this.rows.length;
      while (n && this.rows[n - 1].every(v => v === '')) n--;
      return n;
    },
    getLastColumn() { return 4; },
    getMaxRows() { return this.maxRows; },
    getMaxColumns() { return 26; },
    isSheetHidden() { return this.hidden; },
    hideSheet() { this.hidden = true; },
    insertRowsAfter(_, n) { this.maxRows += n; },
    deleteRows(row, n) {
      if (this.failDelete) throw new Error('timeout');
      this.rows.splice(row - 1, n);
      this.maxRows -= n;
    },
    getRange(row, col, height = 1, width = 1) {
      const sheet = this;
      return {
        getValues: () => Array.from({ length: height }, (_, i) =>
          Array.from({ length: width }, (_, j) => (sheet.rows[row - 1 + i] || [])[col - 1 + j] ?? '')),
        copyTo(dest) { dest.write(this.getValues()); },
        write(values) {
          values.forEach((r, i) => { sheet.rows[row - 1 + i] = r.slice(); });
        },
        clear() { sheet.rows.splice(row - 1, height); }
      };
    },
    createTextFinder(text) {
      const sheet = this;
      return {
        matchFormulaText() { return this; },
        matchCase() { return this; },
        replaceAllWith(to) {
          let n = 0;
          sheet.formulas = (sheet.formulas || []).map(f => {
            const parts = f.split(text);
            n += parts.length - 1;
            return parts.join(to);
          });
          return n;
        }
      };
    }
  };
}

function setup(rows, props = {}) {
  const detail = sheetMock('内訳', [['日付', '費目', '金額', 'メモ'], ...rows], { spare: 0 });
  const year2025 = sheetMock('2025', [], { formulas: ['=SUMIFS(内訳!C:C,内訳!B:B,$A2)', "=SUM('内訳'!C:C)"] });
  const sheets = [detail, year2025];
  const ss = {
    getSpreadsheetTimeZone: () => 'Asia/Tokyo',
    getSheetByName: n => sheets.find(s => s.name === n) || null,
    getNumSheets: () => sheets.length,
    insertSheet(n) { const s = sheetMock(n, []); sheets.push(s); return s; }
  };
  detail.getParent = () => ss;
  context.SpreadsheetApp = { openById: () => ss };
  context.getSheetUchiwake_ = () => detail;
  context.LockService = { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) };
  context.PropertiesService = { getScriptProperties: () => ({
    getProperty: k => props[k] ?? null,
    setProperty: (k, v) => { props[k] = v; },
    deleteProperty: k => { delete props[k]; }
  }) };
  context.sortAndHideBeforeThisMonth_ = () => {};
  context.console = { log() {} };
  return { detail, year2025, ss, props };
}

const rows = () => [
  [day('2024-12-31'), '食費', 1, 'a'], [day('2025-01-01'), '月初残高', 2, 'b'],
  [day('2025-12-31'), '月末残高', 3, 'c'], [day('2026-01-01'), '月初残高', 4, 'd'], ['', '', '', '']
];

test('最も古い前年以前の年と、その行の連続範囲を返す', () => {
  context.dates = [[day('2025-01-01')], [day('2024-12-31')], [day('2025-02-01')], [day('2026-01-01')], ['']];
  const target = vm.runInContext(`pastYearRows_(dates,'2026','Asia/Tokyo')`, context);
  assert.deepEqual(JSON.parse(JSON.stringify(target)), { year: '2024', runs: [[1, 1]] });
  context.dates = [[day('2025-01-01')], [day('2026-01-01')], [day('2025-02-01')]];
  assert.deepEqual(JSON.parse(JSON.stringify(
    vm.runInContext(`pastYearRows_(dates,'2026','Asia/Tokyo')`, context))),
    { year: '2025', runs: [[0, 1], [2, 1]] });
  context.dates = [[day('2026-01-01')], ['']];
  assert.equal(vm.runInContext(`pastYearRows_(dates,'2026','Asia/Tokyo')`, context), null);
});

test('年ごとに非表示の内訳_YYYYへ移し、年シートの参照を書き換え、当年分は残す', () => {
  const { detail, year2025, ss, props } = setup(rows());
  context.Date = fixedDate;
  context.Utilities = { formatDate: d => new Date(d.getTime() + 9 * 3600000).toISOString().slice(0, 4) };
  vm.runInContext('archivePastDetails()', context);
  context.Date = Date;
  assert.deepEqual(detail.rows.slice(1).map(r => r[3]), ['d', '']);
  assert.deepEqual(ss.getSheetByName('内訳_2024').rows.map(r => r[3]), ['メモ', 'a']);
  assert.deepEqual(ss.getSheetByName('内訳_2025').rows.map(r => r[3]), ['メモ', 'b', 'c']);
  assert.ok(ss.getSheetByName('内訳_2025').hidden);
  assert.deepEqual(year2025.formulas,
    ["=SUMIFS('内訳_2025'!C:C,'内訳_2025'!B:B,$A2)", "=SUM('内訳_2025'!C:C)"]);
  assert.deepEqual(props, {});
});

test('コピー後・削除前に止まっても、再実行で重複せずに移る', () => {
  const { detail, ss, props } = setup(rows());
  context.Date = fixedDate;
  context.Utilities = { formatDate: d => new Date(d.getTime() + 9 * 3600000).toISOString().slice(0, 4) };
  detail.failDelete = true;
  assert.throws(() => vm.runInContext('archivePastDetails()', context), /timeout/);
  assert.ok(props.ARCHIVE_PENDING);
  assert.equal(ss.getSheetByName('内訳_2024').rows.length, 2);
  detail.failDelete = false;
  vm.runInContext('archivePastDetails()', context);
  context.Date = Date;
  assert.deepEqual(ss.getSheetByName('内訳_2024').rows.map(r => r[3]), ['メモ', 'a']);
  assert.deepEqual(ss.getSheetByName('内訳_2025').rows.map(r => r[3]), ['メモ', 'b', 'c']);
  assert.deepEqual(detail.rows.slice(1).map(r => r[3]), ['d', '']);
  assert.deepEqual(props, {});
});

test('毎月1日3時の予約を1つだけ作り、既存の予約は置き換える', () => {
  const calls = [];
  const builder = {
    timeBased: () => builder,
    onMonthDay: d => (calls.push(['day', d]), builder),
    atHour: h => (calls.push(['hour', h]), builder),
    inTimezone: z => (calls.push(['tz', z]), builder),
    create: () => calls.push(['create'])
  };
  const old = name => ({ getHandlerFunction: () => name });
  context.console = { log() {} };
  context.ScriptApp = {
    getProjectTriggers: () => [old('archivePastDetails'), old('recordFundNightly')],
    deleteTrigger: t => calls.push(['delete', t.getHandlerFunction()]),
    newTrigger: name => (calls.push(['new', name]), builder)
  };
  vm.runInContext('setupArchiveTrigger()', context);
  assert.deepEqual(calls, [
    ['delete', 'archivePastDetails'], ['new', 'archivePastDetails'],
    ['day', 1], ['hour', 3], ['tz', 'Asia/Tokyo'], ['create']
  ]);
});
