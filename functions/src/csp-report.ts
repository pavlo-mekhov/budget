/**
 * Content-Security-Policy violation reports, sent by browsers to the cspReport function while firebase.json's
 * policy is report-only (README, "Content-Security-Policy"). Each report is cut down to what says which rule
 * to fix: the directive, where the blocked thing came from (an origin, or a keyword such as 'inline'), the
 * page's path and the script's file and line. Query strings and fragments are dropped everywhere, so nothing
 * a URL might carry (a sign-in token, an ID) reaches the logs. Pure, so the root Jest runs its tests
 * (functions/src/__tests__).
 */

/** A real report is well under 2 KB, and a browser batches only a few into one request. */
export const MAX_REPORT_BYTES = 16 * 1024;
/** More reports than this in one request are dropped: nothing a real page sends needs more. */
export const MAX_REPORTS = 10;

/** One violation, as logged. */
export interface CspViolation {
  directive: string;
  /** An origin (`https://example.com`), a keyword the browser reports ('inline', 'eval', 'data', 'blob'…), or ''. */
  blocked: string;
  /** The page's path on the site, e.g. `/transactions`. */
  page: string;
  /** The script that did it, origin and path, or ''. */
  source: string;
  line: number | null;
  /** 'report' while the policy is report-only, 'enforce' once it's enforced (only the Reporting API says). */
  disposition: string;
}

/** The two body formats: `report-uri` (application/csp-report) and `report-to` (application/reports+json). */
export const REPORT_CONTENT_TYPES = ['application/csp-report', 'application/reports+json'] as const;

/** Whether a Content-Type header names one of the report formats (parameters such as charset are ignored). */
export function isReportContentType(header: string | undefined): boolean {
  const type = (header ?? '').split(';')[0].trim().toLowerCase();
  return (REPORT_CONTENT_TYPES as readonly string[]).includes(type);
}

/**
 * The violations in a request body, or [] if it isn't a CSP report. Takes both formats: the older
 * `{"csp-report": {...}}` with hyphenated names, and the Reporting API's array of `{type: "csp-violation",
 * body: {...}}` with camelCase names. Anything else in the body is ignored.
 */
export function parseCspReports(raw: string): CspViolation[] {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return [];
  }
  const found: CspViolation[] = [];
  if (isObject(body) && isObject(body['csp-report'])) {
    const r = body['csp-report'];
    found.push(violation(r['effective-directive'] ?? r['violated-directive'], r['blocked-uri'], r['document-uri'], r['source-file'], r['line-number'], r['disposition']));
  } else if (Array.isArray(body)) {
    for (const report of body.slice(0, MAX_REPORTS)) {
      if (!isObject(report) || report.type !== 'csp-violation' || !isObject(report.body)) continue;
      const r = report.body;
      found.push(violation(r.effectiveDirective, r.blockedURL, r.documentURL ?? report.url, r.sourceFile, r.lineNumber, r.disposition));
    }
  }
  return found;
}

function violation(directive: unknown, blocked: unknown, page: unknown, source: unknown, line: unknown, disposition: unknown): CspViolation {
  return {
    directive: word(directive),
    blocked: originOrKeyword(blocked),
    page: pathOf(page),
    source: withoutQuery(source),
    line: typeof line === 'number' && Number.isInteger(line) && line >= 0 ? line : null,
    disposition: word(disposition),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Directives and dispositions are short lowercase words; anything else is cut to that shape. */
function word(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40) : '';
}

/** `https://host/path?x` becomes `https://host`; a keyword ('inline', 'eval', 'data', 'blob'…) stays as it is. */
function originOrKeyword(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value);
    // data:, blob: and similar have no host: the scheme alone says what was blocked.
    return url.host ? `${url.protocol}//${url.host}` : url.protocol.replace(':', '');
  } catch {
    return word(value);
  }
}

function pathOf(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    return new URL(value).pathname.slice(0, 200);
  } catch {
    return '';
  }
}

function withoutQuery(value: unknown): string {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value);
    return url.host ? `${url.protocol}//${url.host}${url.pathname}`.slice(0, 300) : url.protocol.replace(':', '');
  } catch {
    return word(value);
  }
}
