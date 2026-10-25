import { INCOME_KEYWORDS, MERCHANT_KEYWORDS, OUTFLOW_TRANSFER_KEYWORDS } from './defaults';
import type { Rule } from './types';

const PROVINCES = new Set(['ON', 'QC', 'BC', 'AB', 'MB', 'SK', 'NS', 'NB', 'NL', 'PE', 'PEI', 'YT', 'NT', 'NU', 'CA', 'CAN']);

/** Bank-added noise that says nothing about the merchant. */
const NOISE_PREFIXES = [
  'POS PURCHASE', 'POINT OF SALE', 'INTERAC PURCHASE', 'VISA DEBIT PURCHASE', 'VISA DEBIT', 'DEBIT PURCHASE',
  'PURCHASE', 'PRE AUTHORIZED', 'PREAUTHORIZED', 'PRE AUTH', 'PAP', 'BILL PAYMENT', 'BILL PMT', 'ONLINE BANKING',
  'CONTACTLESS', 'RECURRING', 'IDP PURCHASE', 'OPOS', 'APOS', 'FPOS', 'SQ', 'TST', 'SP', 'PAYPAL', 'PP',
];

/**
 * Normalize a bank description for matching: uppercase, strip accents,
 * punctuation, store numbers and trailing province codes.
 * "TST* Tim Hortons #1234 Toronto ON" → "TIM HORTONS TORONTO"
 */
export function normalizeDescription(description: string): string {
  let s = description
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .replace(/\b\d+\b/g, ' ') // standalone numbers (store #s, card digits)
    .replace(/\s+/g, ' ')
    .trim();

  let changed = true;
  while (changed) {
    changed = false;
    for (const p of NOISE_PREFIXES) {
      if (s === p) break;
      if (s.startsWith(p + ' ')) {
        s = s.slice(p.length + 1);
        changed = true;
      }
    }
  }

  const words = s.split(' ');
  while (words.length > 1 && PROVINCES.has(words[words.length - 1])) words.pop();
  return words.join(' ');
}

/**
 * A short key that groups transactions from the same merchant
 * (first three words of the normalized description).
 */
export function merchantKey(description: string): string {
  return normalizeDescription(description).split(' ').slice(0, 3).join(' ');
}

function containsPhrase(haystack: string, phrase: string): boolean {
  if (!phrase) return false;
  const h = ` ${haystack} `;
  return h.includes(` ${phrase} `) || h.includes(` ${phrase}S `);
}

function longestMatch(normalized: string, table: [string, string[]][]): { categoryId: string; length: number } | null {
  let best: { categoryId: string; length: number } | null = null;
  for (const [categoryId, keywords] of table) {
    for (const kw of keywords) {
      if (kw.length > (best?.length ?? 0) && containsPhrase(normalized, kw)) {
        best = { categoryId, length: kw.length };
      }
    }
  }
  return best;
}

export interface CategorizeResult {
  categoryId: string | null;
  source: 'rule' | 'builtin' | 'none';
}

/**
 * Pick a category for a transaction. User rules win (longest pattern first),
 * then built-in keywords. Unknown inflows stay uncategorized on purpose:
 * guessing "income" for an e-Transfer would inflate the budget.
 * `ownNames` are the user's names, so an e-Transfer to or from themselves counts as a transfer.
 */
export function categorize(
  description: string,
  amountCents: number,
  rules: Rule[],
  validCategoryIds?: Set<string>,
  ownNames: string[] = []
): CategorizeResult {
  const normalized = normalizeDescription(description);
  const isValid = (id: string) => !validCategoryIds || validCategoryIds.has(id);

  let bestRule: Rule | null = null;
  for (const rule of rules) {
    if (!isValid(rule.categoryId)) continue;
    if (rule.pattern.length > (bestRule?.pattern.length ?? 0) && containsPhrase(normalized, rule.pattern)) {
      bestRule = rule;
    }
  }
  if (bestRule) return { categoryId: bestRule.categoryId, source: 'rule' };

  // Money between the user's own accounts isn't income or spending. Money going to savings isn't
  // guessed: whether it counts as saved is the user's call, made once as a rule.
  const transferTo = parseETransfer(normalized);
  const own = transferTo ? isOwnName(transferTo.name, ownNames) : amountCents > 0 && FROM_OWN_ACCOUNT.test(normalized);
  if (own && isValid('transfer')) return { categoryId: 'transfer', source: 'builtin' };

  // E-transfers are often rent, gifts or reimbursements; let the user decide once and learn a rule.
  if (/\bE ?TRANSFER\b|\bETFR\b|\bINTERAC E\b/.test(normalized)) return { categoryId: null, source: 'none' };

  const tables = amountCents > 0 ? [INCOME_KEYWORDS, MERCHANT_KEYWORDS] : [OUTFLOW_TRANSFER_KEYWORDS, MERCHANT_KEYWORDS];
  for (const table of tables) {
    const match = longestMatch(normalized, table);
    if (match && isValid(match.categoryId)) return { categoryId: match.categoryId, source: 'builtin' };
  }
  return { categoryId: null, source: 'none' };
}

/** Clean up a user-typed rule pattern so it matches normalized descriptions. */
export function normalizePattern(pattern: string): string {
  return pattern
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Does a rule pattern match this description? Same whole-word logic as categorize(). */
export function matchesPattern(description: string, pattern: string): boolean {
  return containsPhrase(normalizeDescription(description), normalizePattern(pattern));
}

/** A pattern ending in one of these is too vague ("TRANSFER TO"). */
const CONNECTING_WORDS = new Set(['TO', 'FROM', 'FOR', 'OF', 'AT', 'THE', 'AND', 'IN', 'ON']);

/**
 * What banks put before the other person's name in a normalized e-Transfer description:
 * "INTERAC E TRANSFER SENT FROM" (Neo, money in), "E TRANSFER TO", "E TRANSFER AUTODEPOSIT", "SEND E TFR".
 * The direction word (FROM/TO) is captured.
 */
const E_TRANSFER_PREFIX =
  /^(?:INTERAC )?(?:SEND )?(?:E ?TRANSFER|E ?TFR|ETFR|ETRNSFR|E TRF)(?: (?:SENT|RECEIVED|REQUEST|REQUESTED|FULFILLED|AUTODEPOSIT|AUTO DEPOSIT|DEPOSIT|RECLAIM|CANCELLED|STOPPED))*(?: (FROM|TO))?(?= |$)/;

/** A normalized e-Transfer description split up: the bank's prefix, FROM/TO if given, and the other person's name. */
function parseETransfer(normalized: string): { prefix: string; direction: string | undefined; name: string[] } | null {
  const transfer = E_TRANSFER_PREFIX.exec(normalized);
  if (!transfer) return null;
  // The name runs up to a reference code (letters and digits), and banks show 3 words at most.
  const rest = normalized.slice(transfer[0].length).split(' ').filter(Boolean);
  const end = rest.findIndex((w) => /\d/.test(w));
  return { prefix: transfer[0], direction: transfer[1], name: rest.slice(0, end < 0 ? 3 : Math.min(end, 3)) };
}

/** The other person's name in an e-Transfer ("Interac e-transfer sent from RYAN X" → RYAN, X); null for anything else. */
export function eTransferName(description: string): string[] | null {
  const name = parseETransfer(normalizeDescription(description))?.name;
  return name?.length ? name : null;
}

/**
 * Is this the user's own name, as a bank prints it? Every printed word must start one of the name's words,
 * in either order ("PAVLO M", "MEKHOV PAVLO"), and it takes two: a first name alone is too common.
 */
export function isOwnName(printed: string[], ownNames: string[]): boolean {
  if (printed.length < 2) return false;
  return ownNames.some((own) => {
    const left = normalizeDescription(own).split(' ').filter(Boolean);
    if (left.length < 2) return false;
    return printed.every((p) => {
      const i = left.findIndex((w) => w.startsWith(p));
      if (i >= 0) left.splice(i, 1);
      return i >= 0;
    });
  });
}

/** Money coming back from one of the user's own accounts at the same bank (Neo's "Transfer from Savings"). */
const FROM_OWN_ACCOUNT = /^(?:INTERNET |ONLINE )?(?:TRANSFER|TFR) (?:FROM|FR) (?:SAVINGS|CHEQUING|CHECKING|TFSA|RRSP|FHSA)\b/;

/**
 * Suggested pattern when the user re-categorizes a transaction. Usually the
 * first two words ("TIM HORTONS TORONTO" → "TIM HORTONS"). E-transfers keep
 * only the other person's name, so the rule doesn't match every e-Transfer
 * the bank words the same way. The UI lets the user edit it before saving.
 */
export function rulePatternFor(description: string): string {
  const normalized = normalizeDescription(description);
  const words = normalized.split(' ').filter(Boolean);
  const transfer = parseETransfer(normalized);
  if (transfer) {
    const { prefix, direction, name } = transfer;
    if (name.length > 1) return name.join(' ');
    // One word alone ("JOHN") would also match "JOHN S PIZZA", so it keeps the direction word, or the
    // whole prefix when there's none (4 words would cut "INTERAC E TRANSFER AUTODEPOSIT JOHN" before the name).
    if (name.length === 1) return direction ? `${direction} ${name[0]}` : `${prefix} ${name[0]}`;
  }
  const isTransfer = /^(E ?TRANSFER|ETFR|INTERAC|SEND E|E TFR)/.test(normalized);
  // "TRANSFER TO" (from Neo's "Transfer to Savings") would also match "E TRANSFER TO JANE DOE".
  const length = isTransfer ? 4 : CONNECTING_WORDS.has(words[1]) ? 3 : 2;
  return words.slice(0, length).join(' ');
}
