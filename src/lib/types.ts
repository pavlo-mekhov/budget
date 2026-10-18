/**
 * Core domain types. Money is always stored as integer cents to avoid
 * floating-point drift. Dates are ISO calendar dates ("YYYY-MM-DD") so they
 * sort and range-query as plain strings.
 */

export type Currency = 'CAD' | 'USD';

/** The 50/30/20 buckets, plus income and transfers which sit outside them. */
export type CategoryGroup = 'income' | 'needs' | 'wants' | 'savings' | 'transfer';

export const SPENDING_GROUPS = ['needs', 'wants', 'savings'] as const;
export type SpendingGroup = (typeof SPENDING_GROUPS)[number];

export type AccountType =
  | 'chequing'
  | 'savings'
  | 'credit'
  | 'cash'
  | 'tfsa'
  | 'rrsp'
  | 'fhsa'
  | 'investment'
  | 'loan'
  | 'other';

export interface Account {
  id: string;
  name: string;
  institution: string;
  type: AccountType;
  currency: Currency;
  /** Balance the user last entered (or synced). Liabilities are stored as positive owed amounts. */
  balanceCents: number;
  balanceUpdatedAt: number | null;
  createdAt: number;
}

export interface Category {
  id: string;
  name: string;
  group: CategoryGroup;
  /** Optional per-category monthly spending limit. */
  monthlyLimitCents: number | null;
  order: number;
}

export interface Transaction {
  id: string;
  accountId: string;
  /** "YYYY-MM-DD" */
  date: string;
  /** Negative = money out, positive = money in. */
  amountCents: number;
  description: string;
  categoryId: string | null;
  notes: string;
  source: 'manual' | 'csv' | 'demo';
  /** User confirmed this is not a duplicate charge. */
  notDuplicate?: boolean;
  createdAt: number;
}

export type NewTransaction = Omit<Transaction, 'createdAt'>;

/** firestore.rules rejects a longer transaction description. */
export const MAX_DESCRIPTION_LENGTH = 500;

/** A learned "merchant text → category" rule. */
export interface Rule {
  id: string;
  /** Normalized merchant text to look for (see normalizeDescription). */
  pattern: string;
  categoryId: string;
  createdAt: number;
}

export interface BudgetTargets {
  needs: number;
  wants: number;
  savings: number;
}

export interface Profile {
  displayName: string;
  /** Expected monthly take-home pay. Null = use actual income for the month. */
  monthlyIncomeCents: number | null;
  targets: BudgetTargets;
  createdAt: number;
}

export interface DateRange {
  /** inclusive, "YYYY-MM-DD" */
  from: string;
  /** inclusive, "YYYY-MM-DD" */
  to: string;
}
