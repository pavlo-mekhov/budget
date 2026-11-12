/**
 * What the app assumes or hasn't been able to check, for Settings → Open questions: a fixed list, kept by
 * hand. When one is settled, the app is changed to match and the question comes out of here.
 */

export type OpenQuestionGroup = 'accountant' | 'check' | 'deploy' | 'later';

export const OPEN_QUESTION_GROUPS: { id: OpenQuestionGroup; title: string }[] = [
  { id: 'accountant', title: 'Ask your accountant' },
  { id: 'check', title: 'Check against real data' },
  { id: 'deploy', title: 'After deploying' },
  { id: 'later', title: 'Not built yet' },
];

/** The screens a question can link to. */
export type OpenQuestionPath = '/settings' | '/business' | '/plan' | '/invoices' | '/import' | '/transactions';

export interface OpenQuestion {
  id: string;
  group: OpenQuestionGroup;
  title: string;
  /** What the app does now, and why it matters. */
  detail: string;
  /** The screen it's about. */
  link?: { path: OpenQuestionPath; label: string };
}

export const OPEN_QUESTIONS: OpenQuestion[] = [
  {
    id: 'hst-one-registration',
    group: 'accountant',
    title: 'One GST/HST registration for both businesses?',
    detail:
      'The app assumes your registration is yours, not each business’s, so one return covers both. If each business needs its own, the return has to be worked out per business.',
    link: { path: '/settings', label: 'GST/HST settings' },
  },
  {
    id: 'quick-method-rates',
    group: 'accountant',
    title: 'Quick Method rates, and where the 1% credit goes',
    detail:
      'The rates used, 8.8% for services and 4.4% for goods in Ontario, are from memory, and one rate covers both businesses. The 1% credit is taken off before line 103, and line 101 includes the HST. Check all three: they change what the return says you owe.',
    link: { path: '/settings', label: 'GST/HST settings' },
  },
  {
    id: 'q4-hst-due',
    group: 'accountant',
    title: 'When is a quarterly filer’s Q4 GST/HST payment due?',
    detail:
      'The app uses January 31. If it’s April 30, as for a yearly filer, the Plan and the tax set-aside stop counting an unpaid Q4 three months too early.',
    link: { path: '/plan', label: 'Plan' },
  },
  {
    id: 'accrual-or-cash',
    group: 'accountant',
    title: 'Invoice date or cash basis for the T2125?',
    detail:
      'A business can count revenue from its deposits or from its invoices. Which one you should file on, and whether switching needs the CRA’s approval, is for your accountant.',
    link: { path: '/business', label: 'Business' },
  },
  {
    id: 'hst-invoice-timing',
    group: 'accountant',
    title: 'When is GST/HST on an invoice owed?',
    detail:
      'On the invoices basis, the app counts an invoice’s GST/HST on the invoice date. Retainers, deposits and credit notes aren’t handled.',
    link: { path: '/invoices', label: 'Invoices' },
  },
  {
    id: 'zero-tax-invoices',
    group: 'accountant',
    title: 'Invoices with no tax: zero-rated or exempt?',
    detail:
      'An invoice with no GST/HST is treated as zero-rated, so it counts toward the $30,000 small-supplier limit. The app can’t tell an exempt sale apart.',
  },
  {
    id: 'estimated-itc',
    group: 'accountant',
    title: 'GST/HST on expenses without a receipt',
    detail:
      'Without a receipt, an expense’s GST/HST is estimated at 13/113 of it and claimed, unless you choose to claim only from receipts read (Settings → GST/HST). The estimate is wrong for a vendor outside Ontario (5% GST) or abroad (none), and a receipt’s tax may include PST, which isn’t claimable. The return shows how much of line 106 is from receipts and how much estimated.',
    link: { path: '/settings', label: 'GST/HST settings' },
  },
  {
    id: 'foreign-software-itc',
    group: 'accountant',
    title: 'No ITC on software billed from abroad',
    detail:
      'Adobe, Microsoft, OpenAI, Google and similar subscriptions on Licences & subscriptions get no estimated ITC: we believe such vendors often charge no GST/HST, or charge it under the simplified regime, which can’t be claimed. A receipt read that shows HST is used instead. Check the list, and whether giving them your GST/HST number changes it.',
    link: { path: '/business', label: 'Business' },
  },
  {
    id: 'capital-or-expense',
    group: 'accountant',
    title: 'Capital or expense: the $500 line',
    detail:
      'Office, supplies and other business expenses of $500 or more are asked about as “Capital or expense?”. The $500 is the app’s own line, not the CRA’s: what makes something capital is that it lasts, and small tools may still be capital. Ask which class each capital purchase goes in for CCA.',
    link: { path: '/business', label: 'Business' },
  },
  {
    id: 'unconfirmed-deposits',
    group: 'check',
    title: 'Deposits held out as maybe paying an invoice',
    detail:
      'On the invoices basis, a sales deposit that fits an open invoice or a recorded payment isn’t counted as revenue or GST/HST collected until you confirm it on the Invoices screen. One that fits nothing counts as a sale, so a part payment that isn’t recorded yet is counted twice until it is. Check the held ones against real deposits.',
    link: { path: '/invoices', label: 'Invoices' },
  },
  {
    id: 'flat-income-tax',
    group: 'accountant',
    title: 'The income tax and CPP set-aside is a flat rate',
    detail: 'It’s a share of net business income (25% unless you change it), not the tax brackets and CPP rates. Ask what rate fits your income.',
    link: { path: '/settings', label: 'Tax set-aside' },
  },
  {
    id: 'cibc-etransfer',
    group: 'check',
    title: 'How CIBC’s CSV words e-Transfers',
    detail:
      'The app now reads the sender’s name after a bank prefix like “Internet Banking E-TRANSFER 105467123456 John Smith”, but that format is a guess. Import a real CIBC CSV and check that e-Transfers show the sender’s name and match their invoices.',
    link: { path: '/import', label: 'Import' },
  },
  {
    id: 'real-statements',
    group: 'check',
    title: 'A real CIBC OFX file and a real Neo PDF',
    detail:
      'The balance date in a CIBC OFX file (DTASOF) and the Neo PDF statement layout were built from samples, not your files. Import one of each and check the balances and rows.',
    link: { path: '/import', label: 'Import' },
  },
  {
    id: 'match-windows',
    group: 'check',
    title: 'How far apart a payment and its deposit can be',
    detail:
      'An e-Transfer is matched to its invoice payment up to 7 days either side; a cheque from 3 days before to 14 after. Tune them once real deposits are in.',
    link: { path: '/invoices', label: 'Invoices' },
  },
  {
    id: 'real-phones',
    group: 'check',
    title: 'Sharing files on Android, installing on iPhone',
    detail: 'Sharing a statement or receipt to the app hasn’t been tried on a real Android phone, nor installing it on a real iPhone.',
  },
  {
    id: 'live-receipt-read',
    group: 'deploy',
    title: 'Read one real receipt',
    detail:
      'Receipt reading has never made a live call to Claude. After setting up Storage, the API key secret and the receiptReaders list, read one real receipt.',
  },
  {
    id: 'webhook-url',
    group: 'deploy',
    title: 'Check the invoice webhook URL',
    detail:
      'Compare the invoiceWebhook URL in the deploy output with the one Settings shows. If the deploy refuses its concurrency setting, add cpu: 1.',
    link: { path: '/settings', label: 'Invoice sync' },
  },
  {
    id: 'hosting-headers',
    group: 'deploy',
    title: 'Check the hosting headers and rewrite',
    detail: 'Check the Firebase Hosting headers and rewrite on a preview channel before #14 merges.',
  },
  {
    id: 'record-tax-payments',
    group: 'later',
    title: 'Recording GST/HST payments and instalments',
    detail: 'There’s no way to record a payment to the CRA yet, so tax you’ve paid keeps counting as owed until its due date.',
    link: { path: '/plan', label: 'Plan' },
  },
  {
    id: 'biweekly-pay',
    group: 'later',
    title: 'Pay every two weeks',
    detail: 'The forecast finds only monthly patterns, so pay every two weeks isn’t in it.',
    link: { path: '/plan', label: 'Plan' },
  },
  {
    id: 'cash-invoice-payments',
    group: 'later',
    title: 'Cash payments on invoices',
    detail: 'A cash payment recorded in your invoicing platform isn’t added to a Cash account here, so it has no deposit to match.',
    link: { path: '/invoices', label: 'Invoices' },
  },
  {
    id: 'missing-receipt-threshold',
    group: 'later',
    title: 'The $75 missing-receipt line is the app’s own',
    detail: 'The year-end pack lists expenses over $75 with no receipt. That number is the app’s, not the CRA’s: the CRA expects a record of every expense.',
    link: { path: '/business', label: 'Business' },
  },
];
