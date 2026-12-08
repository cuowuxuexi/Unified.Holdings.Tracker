import axios from 'axios';

export type IpoBoard = 'sh_main' | 'star' | 'sz_main' | 'chinext' | 'bse';

export interface IpoItem {
  secucode: string;
  code: string;
  applyCode: string;
  name: string;
  board: IpoBoard;
  boardLabel: string;
  applyDate: string;
  payDate: string | null;
  listingDate: string | null;
  issuePrice: number | null;
  issuePe: number | null;
  industryPe: number | null;
  applyUpperShares: number | null;
  topMarketCapWan: number | null;
  cashFreeze: boolean;
}

export interface IpoCalendarResponse {
  today: string;
  updatedAt: string;
  stale: boolean;
  items: IpoItem[];
}

interface EastmoneyIpoRow {
  SECUCODE?: unknown;
  SECURITY_CODE?: unknown;
  APPLY_CODE?: unknown;
  SECURITY_NAME?: unknown;
  APPLY_DATE?: unknown;
  BALLOT_PAY_DATE?: unknown;
  LISTING_DATE?: unknown;
  MARKET?: unknown;
  MARKET_TYPE?: unknown;
  MARKET_TYPE_NEW?: unknown;
  TRADE_MARKET?: unknown;
  ISSUE_PRICE?: unknown;
  AFTER_ISSUE_PE?: unknown;
  INDUSTRY_PE?: unknown;
  ONLINE_APPLY_UPPER?: unknown;
  TOP_APPLY_MARKETCAP?: unknown;
}

interface EastmoneyIpoResponse {
  result?: {
    data?: EastmoneyIpoRow[] | null;
  } | null;
}

const EASTMONEY_IPO_URL =
  'https://datacenter-web.eastmoney.com/api/data/v1/get';

const IPO_COLUMNS = [
  'SECUCODE',
  'SECURITY_CODE',
  'APPLY_CODE',
  'SECURITY_NAME',
  'APPLY_DATE',
  'BALLOT_PAY_DATE',
  'LISTING_DATE',
  'MARKET',
  'MARKET_TYPE',
  'MARKET_TYPE_NEW',
  'TRADE_MARKET',
  'ISSUE_PRICE',
  'AFTER_ISSUE_PE',
  'INDUSTRY_PE',
  'ONLINE_APPLY_UPPER',
  'TOP_APPLY_MARKETCAP',
].join(',');

const IPO_CACHE_TTL_MS = 15 * 60 * 1000;
const IPO_TIMEOUT_MS = 8000;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

let cachedEntry: {
  items: IpoItem[];
  updatedAt: string;
  fetchedAtMs: number;
} | null = null;
let inflightFetch: Promise<IpoItem[]> | null = null;

export function getBeijingToday(now: Date = new Date()): string {
  return new Date(now.getTime() + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function extractDateOnly(value: unknown): string | null {
  const text = asText(value);
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(text);
  return match ? match[1] : null;
}

function toPositiveNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

export function classifyIpoBoard(row: EastmoneyIpoRow): {
  board: IpoBoard;
  boardLabel: string;
} {
  const secucode = asText(row.SECUCODE).toUpperCase();
  const code = asText(row.SECURITY_CODE);
  const market = asText(row.MARKET);
  const marketType = asText(row.MARKET_TYPE);
  const marketTypeNew = asText(row.MARKET_TYPE_NEW);
  const tradeMarket = asText(row.TRADE_MARKET);

  if (
    secucode.endsWith('.BJ') ||
    marketType === '北交所' ||
    marketTypeNew === '北交所' ||
    tradeMarket.includes('北京')
  ) {
    return { board: 'bse', boardLabel: '北交所' };
  }
  if (
    code.startsWith('688') ||
    market.includes('科创板') ||
    marketType === '科创板' ||
    marketTypeNew.includes('科创板')
  ) {
    return { board: 'star', boardLabel: '科创板' };
  }
  if (
    /^30[01]/.test(code) ||
    market.includes('创业板') ||
    marketTypeNew.includes('创业板')
  ) {
    return { board: 'chinext', boardLabel: '创业板' };
  }
  if (
    secucode.endsWith('.SH') ||
    market.includes('上交所') ||
    tradeMarket.includes('上海')
  ) {
    return { board: 'sh_main', boardLabel: '沪主板' };
  }
  return { board: 'sz_main', boardLabel: '深主板' };
}

export function normalizeIpoRow(row: EastmoneyIpoRow): IpoItem | null {
  const code = asText(row.SECURITY_CODE);
  const name = asText(row.SECURITY_NAME);
  const applyDate = extractDateOnly(row.APPLY_DATE);
  if (!code || !name || !applyDate) return null;

  const secucode = asText(row.SECUCODE) || code;
  const applyCode = asText(row.APPLY_CODE) || code;
  const { board, boardLabel } = classifyIpoBoard(row);
  const cashFreeze = board === 'bse';

  return {
    secucode,
    code,
    applyCode,
    name,
    board,
    boardLabel,
    applyDate,
    payDate: cashFreeze ? null : extractDateOnly(row.BALLOT_PAY_DATE),
    listingDate: extractDateOnly(row.LISTING_DATE),
    issuePrice: toPositiveNumber(row.ISSUE_PRICE),
    issuePe: toPositiveNumber(row.AFTER_ISSUE_PE),
    industryPe: toPositiveNumber(row.INDUSTRY_PE),
    applyUpperShares: toPositiveNumber(row.ONLINE_APPLY_UPPER),
    topMarketCapWan: cashFreeze
      ? null
      : toPositiveNumber(row.TOP_APPLY_MARKETCAP),
    cashFreeze,
  };
}

async function fetchRawIpos(): Promise<IpoItem[]> {
  const response = await axios.get<EastmoneyIpoResponse>(EASTMONEY_IPO_URL, {
    params: {
      sortColumns: 'APPLY_DATE,SECURITY_CODE',
      sortTypes: '-1,-1',
      pageSize: 30,
      pageNumber: 1,
      reportName: 'RPTA_APP_IPOAPPLY',
      columns: IPO_COLUMNS,
    },
    timeout: IPO_TIMEOUT_MS,
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Referer: 'https://data.eastmoney.com/xg/xg/',
    },
  });

  const rows = response.data?.result?.data;
  if (!Array.isArray(rows)) {
    throw new Error('Eastmoney IPO response missing result.data');
  }

  const seen = new Set<string>();
  const items: IpoItem[] = [];
  for (const row of rows) {
    const normalized = normalizeIpoRow(row);
    if (!normalized) continue;
    const key = normalized.secucode || normalized.code;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(normalized);
  }

  items.sort(
    (a, b) =>
      a.applyDate.localeCompare(b.applyDate) ||
      a.applyCode.localeCompare(b.applyCode)
  );
  return items;
}

export function clearIpoCache(): void {
  cachedEntry = null;
  inflightFetch = null;
}

export async function fetchAshareIpos(
  now: Date = new Date()
): Promise<IpoCalendarResponse> {
  const today = getBeijingToday(now);
  const nowMs = now.getTime();

  if (cachedEntry && nowMs - cachedEntry.fetchedAtMs < IPO_CACHE_TTL_MS) {
    return {
      today,
      updatedAt: cachedEntry.updatedAt,
      stale: false,
      items: cachedEntry.items,
    };
  }

  try {
    if (!inflightFetch) {
      inflightFetch = fetchRawIpos().finally(() => {
        inflightFetch = null;
      });
    }
    const items = await inflightFetch;
    const updatedAt = now.toISOString();
    cachedEntry = { items, updatedAt, fetchedAtMs: nowMs };
    return { today, updatedAt, stale: false, items };
  } catch (error) {
    if (cachedEntry) {
      console.warn(
        '[ipoApi] Eastmoney fetch failed, serving stale cache:',
        error instanceof Error ? error.message : error
      );
      return {
        today,
        updatedAt: cachedEntry.updatedAt,
        stale: true,
        items: cachedEntry.items,
      };
    }
    throw error;
  }
}
