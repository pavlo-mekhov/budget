import type { Account, Category, DateRange, NewTransaction, Profile, Rule, Transaction } from '@/lib/types';

export type Unsubscribe = () => void;

export type AccountInput = Omit<Account, 'id' | 'createdAt'> & { id?: string };
export type CategoryInput = Omit<Category, 'id'> & { id?: string };
export type TransactionPatch = Partial<Omit<Transaction, 'id' | 'createdAt'>>;

/**
 * Everything the UI needs from storage. Firestore implements it for real
 * use; the in-memory store powers demo mode. Keeping this seam also means a
 * bank-sync backend (Flinks/Plaid, later Canada's open banking APIs) only
 * has to produce `NewTransaction`s — the UI doesn't change.
 *
 * Writes resolve once applied locally, without waiting for the server (which offline may be never),
 * so editors close at once. Those that read the server first (deleteAccount, deleteCategory,
 * addTransactions of imported rows) resolve once the server has the writes, and fail offline.
 */
export interface FinanceStore {
  /** Create the profile and starter categories on first sign-in. */
  ensureSetup(displayName: string): Promise<void>;

  watchProfile(cb: (profile: Profile | null) => void): Unsubscribe;
  watchAccounts(cb: (accounts: Account[]) => void): Unsubscribe;
  watchCategories(cb: (categories: Category[]) => void): Unsubscribe;
  watchRules(cb: (rules: Rule[]) => void): Unsubscribe;
  watchTransactions(range: DateRange, cb: (transactions: Transaction[]) => void): Unsubscribe;
  /** One-off read of the transactions dated on any of these days, in every account. */
  getTransactionsOn(dates: string[]): Promise<Transaction[]>;

  updateProfile(patch: Partial<Profile>): Promise<void>;

  saveAccount(input: AccountInput): Promise<string>;
  /** Deletes the account and all of its transactions. */
  deleteAccount(id: string): Promise<void>;

  saveCategory(input: CategoryInput): Promise<string>;
  /** Transactions in the category become uncategorized; rules pointing at it are removed. */
  deleteCategory(id: string): Promise<void>;

  saveRule(pattern: string, categoryId: string): Promise<void>;
  deleteRule(id: string): Promise<void>;

  /** Insert transactions, skipping IDs that already exist. */
  addTransactions(transactions: NewTransaction[]): Promise<{ added: number; skipped: number }>;
  updateTransaction(id: string, patch: TransactionPatch): Promise<void>;
  /** Set a category on many transactions at once (used when a new rule is learned). */
  recategorize(ids: string[], categoryId: string | null): Promise<void>;
  deleteTransaction(id: string): Promise<void>;
}
