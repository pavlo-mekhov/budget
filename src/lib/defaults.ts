import type { BudgetTargets, Category, CategoryGroup } from './types';

export const DEFAULT_TARGETS: BudgetTargets = { needs: 50, wants: 30, savings: 20 };

type DefaultCategory = Omit<Category, 'order' | 'monthlyLimitCents'>;

/** Starter categories. IDs are stable slugs so built-in keyword rules can reference them. */
const STARTER: DefaultCategory[] = [
  { id: 'salary', name: 'Salary & wages', group: 'income' },
  { id: 'benefits', name: 'Government benefits', group: 'income' },
  { id: 'other-income', name: 'Other income', group: 'income' },

  { id: 'housing', name: 'Rent / mortgage', group: 'needs' },
  { id: 'utilities', name: 'Utilities', group: 'needs' },
  { id: 'phone-internet', name: 'Phone & internet', group: 'needs' },
  { id: 'groceries', name: 'Groceries', group: 'needs' },
  { id: 'transit', name: 'Transit & rides', group: 'needs' },
  { id: 'gas-auto', name: 'Gas & auto', group: 'needs' },
  { id: 'insurance', name: 'Insurance', group: 'needs' },
  { id: 'health', name: 'Health & pharmacy', group: 'needs' },
  { id: 'childcare', name: 'Childcare & education', group: 'needs' },
  { id: 'fees', name: 'Bank fees & interest', group: 'needs' },
  { id: 'taxes', name: 'Taxes', group: 'needs' },

  { id: 'dining', name: 'Dining & drinks', group: 'wants' },
  { id: 'coffee', name: 'Coffee', group: 'wants' },
  { id: 'shopping', name: 'Shopping', group: 'wants' },
  { id: 'subscriptions', name: 'Subscriptions', group: 'wants' },
  { id: 'entertainment', name: 'Entertainment', group: 'wants' },
  { id: 'travel', name: 'Travel', group: 'wants' },
  { id: 'personal-care', name: 'Personal care & fitness', group: 'wants' },
  { id: 'gifts', name: 'Gifts & donations', group: 'wants' },

  { id: 'tfsa', name: 'TFSA', group: 'savings' },
  { id: 'rrsp', name: 'RRSP', group: 'savings' },
  { id: 'fhsa', name: 'FHSA', group: 'savings' },
  { id: 'emergency-fund', name: 'Emergency fund', group: 'savings' },
  { id: 'investments', name: 'Other investing', group: 'savings' },
  { id: 'debt-payoff', name: 'Extra debt payments', group: 'savings' },

  { id: 'transfer', name: 'Transfers between accounts', group: 'transfer' },
  { id: 'cc-payment', name: 'Credit card payment', group: 'transfer' },
];

export function defaultCategories(): Category[] {
  return STARTER.map((c, i) => ({ ...c, monthlyLimitCents: null, order: i }));
}

export const GROUP_LABELS: Record<CategoryGroup, string> = {
  income: 'Income',
  needs: 'Needs',
  wants: 'Wants',
  savings: 'Savings & debt',
  transfer: 'Transfers',
  business: 'Business (T2125)',
};

export const GROUP_ORDER: CategoryGroup[] = ['income', 'needs', 'wants', 'savings', 'transfer', 'business'];

/**
 * Personal categories for money moving between the user and their business, added with the first business.
 * Pay drawn from the business is the household's income. Money put into the business is still the user's,
 * lent to it, so it's neither spending nor saving.
 */
export const OWNER_CATEGORIES: Omit<Category, 'order' | 'monthlyLimitCents'>[] = [
  { id: 'owner-draw', name: 'Pay from your business', group: 'income' },
  { id: 'owner-contribution', name: 'Money put into your business', group: 'transfer' },
];

/**
 * A sole proprietor's categories, each on its line of the CRA's T2125. Line numbers are from the form's
 * Part 3 (income) and Part 4 (expenses); check them against the current year's form with an accountant.
 * Added when the user adds their first business, with OWNER_CATEGORIES.
 *
 * `hst` is the usual GST/HST treatment of the line's money, editable per category. Exempt: interest and bank
 * charges and insurance (financial services and insurance are exempt supplies), wages (no HST on pay),
 * property taxes, bad debts (written-off sales, not a purchase), and other income (mostly interest and
 * rewards here: see PERSONAL_TO_BUSINESS). The rest is taxable, though some of it may not be: a government
 * licence fee, residential rent, or a foreign vendor who charges no HST. A receipt's tax beats the estimate.
 */
export const BUSINESS_CATEGORIES: Omit<Category, 'order' | 'monthlyLimitCents'>[] = [
  { id: 'biz-sales', name: 'Sales, fees & commissions', group: 'business', t2125: { line: '8000', kind: 'income' }, hst: 'taxable' },
  { id: 'biz-other-income', name: 'Other business income', group: 'business', t2125: { line: '8230', kind: 'income' }, hst: 'exempt' },
  { id: 'biz-advertising', name: 'Advertising', group: 'business', t2125: { line: '8521', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-meals', name: 'Meals & entertainment', group: 'business', t2125: { line: '8523', kind: 'expense', deductiblePercent: 50 }, hst: 'taxable' },
  { id: 'biz-bad-debts', name: 'Bad debts', group: 'business', t2125: { line: '8590', kind: 'expense' }, hst: 'exempt' },
  { id: 'biz-insurance', name: 'Insurance', group: 'business', t2125: { line: '8690', kind: 'expense' }, hst: 'exempt' },
  { id: 'biz-interest', name: 'Interest & bank charges', group: 'business', t2125: { line: '8710', kind: 'expense' }, hst: 'exempt' },
  { id: 'biz-licences', name: 'Licences, memberships & subscriptions', group: 'business', t2125: { line: '8760', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-office', name: 'Office expenses', group: 'business', t2125: { line: '8810', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-supplies', name: 'Supplies', group: 'business', t2125: { line: '8811', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-professional', name: 'Legal, accounting & professional fees', group: 'business', t2125: { line: '8860', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-management', name: 'Management & admin fees', group: 'business', t2125: { line: '8871', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-rent', name: 'Rent', group: 'business', t2125: { line: '8910', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-repairs', name: 'Repairs & maintenance', group: 'business', t2125: { line: '8960', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-wages', name: 'Salaries, wages & benefits', group: 'business', t2125: { line: '9060', kind: 'expense' }, hst: 'exempt' },
  { id: 'biz-property-tax', name: 'Property taxes', group: 'business', t2125: { line: '9180', kind: 'expense' }, hst: 'exempt' },
  { id: 'biz-travel', name: 'Travel', group: 'business', t2125: { line: '9200', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-phone', name: 'Telephone & utilities', group: 'business', t2125: { line: '9220', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-fuel', name: 'Fuel (not for vehicles)', group: 'business', t2125: { line: '9224', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-delivery', name: 'Delivery, freight & courier', group: 'business', t2125: { line: '9275', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-vehicle', name: 'Motor vehicle expenses', group: 'business', t2125: { line: '9281', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-other', name: 'Other business expenses', group: 'business', t2125: { line: '9270', kind: 'expense' }, hst: 'taxable' },
  { id: 'biz-equipment', name: 'Equipment & vehicle purchases (CCA)', group: 'business', t2125: { line: '9936', kind: 'capital' }, hst: 'taxable' },
];

/**
 * The business category for a personal one, so a business account's imports land on T2125 lines: a
 * coffee with a client is a meal, a phone bill is line 9220. Personal categories with no business meaning
 * (groceries, health) map to nothing, leaving the row for the user.
 */
export const PERSONAL_TO_BUSINESS: Record<string, string> = {
  dining: 'biz-meals',
  coffee: 'biz-meals',
  entertainment: 'biz-meals',
  'phone-internet': 'biz-phone',
  utilities: 'biz-phone',
  subscriptions: 'biz-licences',
  fees: 'biz-interest',
  'gas-auto': 'biz-vehicle',
  transit: 'biz-travel',
  travel: 'biz-travel',
  shopping: 'biz-office',
  insurance: 'biz-insurance',
  housing: 'biz-rent',
  'other-income': 'biz-other-income',
};

/**
 * Software and online services billed, as far as we know, from outside Canada. A purchase from one on the
 * licences and subscriptions line (8760) with no receipt read gets no estimated ITC (hst.ts): a vendor
 * outside Canada often charges no GST/HST, and as we understand it the HST one registered under the CRA's
 * simplified regime charges can't be claimed as an ITC at all. Matched as whole words, as the keywords
 * below are. Check with an accountant; a receipt that shows HST is used whatever this says.
 */
export const FOREIGN_SOFTWARE_KEYWORDS: string[] = [
  'ADOBE', 'MICROSOFT', 'MSFT', 'OPENAI', 'CHATGPT', 'ANTHROPIC', 'CLAUDE AI', 'GOOGLE WORKSPACE', 'GSUITE', 'GOOGLE CLOUD',
  'GOOGLE STORAGE', 'GOOGLE ONE', 'ICLOUD', 'APPLE COM BILL', 'DROPBOX', 'ZOOM', 'SLACK', 'NOTION', 'CANVA', 'FIGMA',
  'GITHUB', 'ATLASSIAN', 'AWS', 'AMAZON WEB SERVICES', 'MAILCHIMP', 'SQUARESPACE', 'CALENDLY', 'DOCUSIGN',
];

/**
 * Built-in merchant keywords (Canadian-focused). Matched as whole words against
 * the normalized description. The longest matching keyword wins, so
 * "PETRO CANADA GAS BAR" lands in gas (not "BAR" → dining) and "UBER EATS"
 * beats "UBER". Ties go to the earlier entry.
 *
 * This is a starting point — user-learned rules always take priority.
 */
export const MERCHANT_KEYWORDS: [categoryId: string, keywords: string[]][] = [
  ['dining', ['UBER EATS', 'UBEREATS', 'SKIP THE DISHES', 'SKIPTHEDISHES', 'DOORDASH', 'FANTUAN']],
  ['subscriptions', [
    'AMAZON PRIME', 'AMZN PRIME', 'PRIME VIDEO', 'NETFLIX', 'SPOTIFY', 'DISNEY PLUS', 'DISNEYPLUS', 'CRAVE',
    'APPLE COM BILL', 'ICLOUD', 'YOUTUBE PREMIUM', 'GOOGLE STORAGE', 'GOOGLE ONE', 'PATREON', 'ADOBE',
    'MICROSOFT', 'OPENAI', 'CHATGPT', 'AUDIBLE', 'PARAMOUNT', 'DAZN', 'SIRIUSXM',
  ]],
  ['coffee', ['TIM HORTONS', 'TIMHORTONS', 'TIM HORTON', 'STARBUCKS', 'SECOND CUP', 'BALZACS', 'COFFEE', 'CAFE']],
  ['groceries', [
    'LOBLAWS', 'LOBLAW', 'NO FRILLS', 'NOFRILLS', 'METRO', 'SOBEYS', 'FOOD BASICS', 'FRESHCO', 'FARM BOY',
    'SAFEWAY', 'SAVE ON FOODS', 'SUPERSTORE', 'REAL CANADIAN', 'ZEHRS', 'FORTINOS', 'VALU MART', 'YOUR INDEPENDENT',
    'IGA', 'MAXI', 'PROVIGO', 'SUPER C', 'LONGOS', 'WHOLE FOODS', 'COSTCO', 'T T SUPERMARKET', 'INSTACART',
    'ADONIS', 'NATIONS FRESH', 'CO OP FOOD', 'GROCERY', 'GROCERIES',
  ]],
  ['dining', [
    'MCDONALDS', 'MCDONALD', 'A W', 'HARVEYS', 'WENDYS', 'BURGER KING', 'KFC', 'POPEYES', 'SUBWAY', 'CHIPOTLE',
    'PIZZA', 'PIZZA PIZZA', 'DOMINOS', 'PIZZA HUT', 'MARY BROWNS', 'OSMOW', 'BARBURRITO', 'MUCHO BURRITO',
    'SUSHI', 'RAMEN', 'PHO', 'SHAWARMA', 'RESTAURANT', 'GRILL', 'BISTRO', 'PUB', 'TAVERN', 'BAR',
    'LCBO', 'SAQ', 'BEER STORE', 'BC LIQUOR', 'LIQUOR', 'WINE RACK',
  ]],
  ['transit', ['PRESTO', 'TTC', 'GO TRANSIT', 'OC TRANSPO', 'STM', 'TRANSLINK', 'COMPASS', 'UBER', 'LYFT', 'VIA RAIL', 'TAXI', 'BIXI']],
  ['gas-auto', [
    'PETRO CANADA', 'PETROCAN', 'PETRO CAN', 'ESSO', 'SHELL', 'PIONEER', 'ULTRAMAR', 'HUSKY', 'MOBIL', 'IRVING',
    'CIRCLE K', 'CO OP GAS', 'CANADIAN TIRE GAS', 'COSTCO GAS', 'GAS BAR', 'GREEN P', 'IMPARK', 'PARKING', 'INDIGO PARK',
    'JIFFY LUBE', 'MR LUBE', '407 ETR', 'SERVICEONTARIO',
  ]],
  ['utilities', ['HYDRO', 'ENBRIDGE', 'TORONTO WATER', 'FORTISBC', 'FORTIS', 'EPCOR', 'ATCO', 'ENMAX', 'ALECTRA', 'UTILITIES', 'UTILITY', 'RELIANCE HOME']],
  ['phone-internet', [
    'ROGERS', 'BELL', 'BELL CANADA', 'TELUS', 'FIDO', 'KOODO', 'VIRGIN PLUS', 'VIRGIN MOBILE', 'FREEDOM MOBILE',
    'VIDEOTRON', 'SHAW', 'PUBLIC MOBILE', 'CHATR', 'LUCKY MOBILE', 'COGECO', 'TEKSAVVY', 'EASTLINK', 'STARLINK',
  ]],
  ['health', [
    'SHOPPERS DRUG', 'SHOPPERS DRUG MART', 'REXALL', 'LONDON DRUGS', 'JEAN COUTU', 'PHARMAPRIX', 'UNIPRIX', 'PHARMACY',
    'PHARMASAVE', 'DENTAL', 'DENTIST', 'PHYSIO', 'CLINIC', 'OPTOMETRY', 'MEDICAL',
  ]],
  ['personal-care', ['GOODLIFE', 'FIT4LESS', 'PLANET FITNESS', 'ANYTIME FITNESS', 'SALON', 'BARBER', 'SPA', 'SEPHORA']],
  ['entertainment', ['CINEPLEX', 'LANDMARK CINEMAS', 'TICKETMASTER', 'STEAM', 'STEAMGAMES', 'PLAYSTATION', 'XBOX', 'NINTENDO', 'EVENTBRITE']],
  ['travel', ['AIR CANADA', 'WESTJET', 'PORTER', 'FLAIR', 'AIRBNB', 'EXPEDIA', 'BOOKING COM', 'HOTEL', 'MARRIOTT', 'HILTON']],
  ['shopping', [
    'AMAZON', 'AMZN', 'AMAZON CA', 'AMZN MKTP', 'WALMART', 'CANADIAN TIRE', 'CDN TIRE', 'BEST BUY', 'IKEA', 'WINNERS',
    'HOMESENSE', 'MARSHALLS', 'DOLLARAMA', 'HOME DEPOT', 'RONA', 'LOWES', 'SPORT CHEK', 'HUDSON S BAY', 'SIMONS',
    'UNIQLO', 'H M', 'ZARA', 'LULULEMON', 'STAPLES', 'EBAY', 'ETSY', 'SHEIN', 'TEMU', 'ALIEXPRESS', 'INDIGO', 'MEC',
    'GIANT TIGER', 'APPLE STORE',
  ]],
  ['insurance', ['INSURANCE', 'INTACT', 'AVIVA', 'BELAIR', 'ECONOMICAL', 'WAWANESA', 'SUN LIFE', 'MANULIFE', 'CANADA LIFE', 'SQUARE ONE', 'SONNET']],
  ['housing', ['RENT', 'MORTGAGE', 'PROPERTY MANAGEMENT', 'CONDO FEE', 'CONDO FEES', 'STRATA']],
  ['childcare', ['DAYCARE', 'CHILDCARE', 'TUITION', 'UNIVERSITY', 'COLLEGE']],
  ['taxes', ['CRA', 'CANADA REVENUE', 'REVENU QUEBEC', 'PROPERTY TAX', 'TAX PAYMENT']],
  ['fees', ['SERVICE CHARGE', 'MONTHLY FEE', 'ACCOUNT FEE', 'MONTHLY ACCOUNT FEE', 'NSF', 'OVERDRAFT', 'ANNUAL FEE', 'INTEREST CHARGE', 'PURCHASE INTEREST', 'FOREIGN TRANSACTION FEE']],
  ['tfsa', ['TFSA']],
  ['rrsp', ['RRSP']],
  ['fhsa', ['FHSA']],
  ['investments', ['WEALTHSIMPLE', 'QUESTRADE', 'INTERACTIVE BROKERS', 'MOOMOO']],
  ['gifts', ['DONATION', 'CANADAHELPS', 'CHARITY']],
];

/** Only applied to money coming in. */
export const INCOME_KEYWORDS: [categoryId: string, keywords: string[]][] = [
  ['salary', ['PAYROLL', 'SALARY', 'DIRECT DEPOSIT', 'DIRECT DEP', 'DIR DEP', 'PAY DEPOSIT', 'PAYROLL DEPOSIT', 'WAGES']],
  ['benefits', ['CCB', 'CANADA CHILD BENEFIT', 'GST CREDIT', 'GSTC', 'GST HST CREDIT', 'CANADA CARBON', 'CANADA FED', 'EI CANADA', 'EMPLOYMENT INSURANCE', 'CPP', 'OAS', 'CANADA DENTAL']],
  ['other-income', ['INTEREST', 'INTEREST PAID', 'DIVIDEND', 'CASHBACK', 'CASH BACK', 'REWARDS']],
  ['cc-payment', ['PAYMENT THANK YOU', 'PAYMENT RECEIVED', 'PAYMENT THANKYOU', 'PAIEMENT MERCI']],
];

/** Applied to money going out, before merchant keywords. */
export const OUTFLOW_TRANSFER_KEYWORDS: [categoryId: string, keywords: string[]][] = [
  ['cc-payment', ['VISA PAYMENT', 'PAYMENT VISA', 'MASTERCARD PAYMENT', 'PAYMENT MASTERCARD', 'AMEX PAYMENT', 'AMERICAN EXPRESS', 'CREDIT CARD PAYMENT', 'CC PAYMENT']],
  ['fees', ['INTEREST CHARGE', 'INTEREST']],
];
