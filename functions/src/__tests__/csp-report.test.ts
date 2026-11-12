import { isReportContentType, MAX_REPORTS, parseCspReports } from '../csp-report';

describe('isReportContentType', () => {
  it('takes both report formats, with or without parameters', () => {
    expect(isReportContentType('application/csp-report')).toBe(true);
    expect(isReportContentType('application/reports+json; charset=utf-8')).toBe(true);
    expect(isReportContentType('Application/CSP-Report')).toBe(true);
  });

  it('refuses anything else', () => {
    expect(isReportContentType('application/json')).toBe(false);
    expect(isReportContentType('text/plain')).toBe(false);
    expect(isReportContentType(undefined)).toBe(false);
  });
});

describe('parseCspReports', () => {
  it('reads a report-uri report, keeping only origins and paths', () => {
    const body = JSON.stringify({
      'csp-report': {
        'document-uri': 'https://mekhov-budget.web.app/transactions?id=abc#x',
        'violated-directive': 'script-src-elem',
        'effective-directive': 'script-src-elem',
        'blocked-uri': 'https://evil.example.com/x.js?token=secret',
        'source-file': 'https://mekhov-budget.web.app/_expo/static/js/web/entry-1.js?v=2',
        'line-number': 12,
        disposition: 'report',
      },
    });
    expect(parseCspReports(body)).toEqual([
      {
        directive: 'script-src-elem',
        blocked: 'https://evil.example.com',
        page: '/transactions',
        source: 'https://mekhov-budget.web.app/_expo/static/js/web/entry-1.js',
        line: 12,
        disposition: 'report',
      },
    ]);
  });

  it('falls back to the violated directive, and keeps keywords and schemes as they are', () => {
    const inline = JSON.stringify({ 'csp-report': { 'violated-directive': 'style-src', 'blocked-uri': 'inline', 'document-uri': 'https://mekhov-budget.web.app/' } });
    expect(parseCspReports(inline)[0]).toMatchObject({ directive: 'style-src', blocked: 'inline', page: '/', source: '', line: null });
    const data = JSON.stringify({ 'csp-report': { 'effective-directive': 'img-src', 'blocked-uri': 'data:image/png;base64,AAAA' } });
    expect(parseCspReports(data)[0]).toMatchObject({ directive: 'img-src', blocked: 'data' });
  });

  it('reads a Reporting API batch, skipping reports of other types', () => {
    const body = JSON.stringify([
      { type: 'deprecation', url: 'https://mekhov-budget.web.app/', body: {} },
      {
        type: 'csp-violation',
        url: 'https://mekhov-budget.web.app/import',
        body: { effectiveDirective: 'connect-src', blockedURL: 'https://example.com/api?q=1', sourceFile: 'https://mekhov-budget.web.app/a.js', lineNumber: 3, disposition: 'report' },
      },
    ]);
    expect(parseCspReports(body)).toEqual([
      { directive: 'connect-src', blocked: 'https://example.com', page: '/import', source: 'https://mekhov-budget.web.app/a.js', line: 3, disposition: 'report' },
    ]);
  });

  it('takes at most MAX_REPORTS from one batch', () => {
    const one = { type: 'csp-violation', body: { effectiveDirective: 'img-src', blockedURL: 'https://example.com/a.png' } };
    expect(parseCspReports(JSON.stringify(Array(50).fill(one)))).toHaveLength(MAX_REPORTS);
  });

  it('cuts odd values down instead of logging them as sent', () => {
    const body = JSON.stringify({ 'csp-report': { 'effective-directive': 'script-src\n<b>x</b>', 'blocked-uri': 'not a url\nINJECTED', 'line-number': -1 } });
    expect(parseCspReports(body)[0]).toMatchObject({ directive: 'script-srcbxb', blocked: 'notaurlinjected', line: null });
  });

  it('returns nothing for a body that isn’t a report', () => {
    expect(parseCspReports('not json')).toEqual([]);
    expect(parseCspReports('{}')).toEqual([]);
    expect(parseCspReports('[1, null, "x"]')).toEqual([]);
    expect(parseCspReports('null')).toEqual([]);
  });
});
