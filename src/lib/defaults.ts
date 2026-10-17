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
};

export const GROUP_ORDER: CategoryGroup[] = ['income', 'needs', 'wants', 'savings', 'transfer'];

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
