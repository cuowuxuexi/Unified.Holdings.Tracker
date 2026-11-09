import axios from 'axios';
import iconv from 'iconv-lite';
import pLimit from 'p-limit';
import { KlinePoint, Quote } from '../types'; // Import KlinePoint from central types
import { cacheService } from '@uht/infra/cache/cache-service'; // K线缓存服务
import {
  getWeekBasePrice,
  getMonthBasePrice,
  getYearBasePrice,
} from './calculation/base-price';

// Removed local Quote interface definition

// Removed local KlinePoint definition as it's imported now
const TENCENT_QUOTE_URL = 'https://qt.gtimg.cn/q=';

// K线数据缓存配置
const KLINE_CACHE_PREFIX = 'kline:';
const KLINE_CACHE_TTL = 15 * 60 * 1000; // 15分钟缓存
const KLINE_WAF_CACHE_TTL = 2 * 60 * 1000; // 全主机 WAF 501 后短缓存，避免打爆事件循环

// 行情数据缓存配置
const QUOTE_CACHE_PREFIX = 'quote:';
const QUOTE_CACHE_TTL = 30 * 1000; // 30秒缓存
const BASE_PRICE_CONCURRENCY = 5;
const basePriceLimiter = pLimit(BASE_PRICE_CONCURRENCY);

/**
 * 解析腾讯 API 返回的单条行情数据字符串
 * @param line - 单条行情数据字符串，例如 v_sh600519="1~贵州茅台~600519~1634.00~..."
 * @returns 解析后的 Quote 对象或 null (如果解析失败)
 */
function parseQuoteLine(line: string): Quote | null {
  if (!line || !line.trim()) return null;

  const parts = line.split('=');
  if (parts.length < 2) return null;

  // 如 sh600519, hk00700, usAAPL；港股实时行情返回 v_r_hk00700，去掉 r_ 还原代码
  const codeWithPrefix = parts[0].replace('v_', '').replace(/^r_/, '').trim();
  const dataString = parts[1].replace(/"/g, '').trim(); // 去掉引号
  const dataParts = dataString.split('~');

  if (dataParts.length < 5) return null; // 基础数据不足

  try {
    const quote: Partial<Quote> = {
      code: codeWithPrefix,
      timestamp: Date.now(), // 暂时使用当前时间戳，后续可考虑解析时间字段
    };

    const market = codeWithPrefix.substring(0, 2); // sh, sz, hk, us

    if (market === 'sh' || market === 'sz') {
      // A 股
      if (dataParts.length >= 48) {
        // 确保 A 股数据字段足够
        quote.name = dataParts[1];
        quote.currentPrice = parseFloat(dataParts[3]);
        quote.prevClosePrice = parseFloat(dataParts[4]);
        quote.openPrice = parseFloat(dataParts[5]);
        quote.volume = parseFloat(dataParts[6]); // 单位：手
        // dataParts[7] 是外盘
        quote.highPrice = parseFloat(dataParts[33]);
        quote.lowPrice = parseFloat(dataParts[34]);
        quote.changeAmount = parseFloat(dataParts[31]);
        quote.changePercent = parseFloat(dataParts[32]);
        quote.turnover = parseFloat(dataParts[37]); // 单位：万元
        quote.peRatio = parseFloat(dataParts[39]) || undefined; // 市盈率(动)
        quote.marketCap = parseFloat(dataParts[45]) || undefined; // 总市值 (亿)

        // 时间戳在 dataParts[30] 格式如 20240101150000，可以解析
        const timeStr = dataParts[30];
        if (timeStr && timeStr.length === 14) {
          const year = parseInt(timeStr.substring(0, 4), 10);
          const month = parseInt(timeStr.substring(4, 6), 10) - 1; // 月份从0开始
          const day = parseInt(timeStr.substring(6, 8), 10);
          const hour = parseInt(timeStr.substring(8, 10), 10);
          const minute = parseInt(timeStr.substring(10, 12), 10);
          const second = parseInt(timeStr.substring(12, 14), 10);
          // 注意：这里使用本地时区创建Date对象，腾讯返回的可能是北京时间
          quote.timestamp = new Date(
            year,
            month,
            day,
            hour,
            minute,
            second
          ).getTime();
        }
      } else {
        console.warn(
          `[parseQuoteLine] Insufficient data fields for A-share quote: ${codeWithPrefix}`
        );
        return null;
      }
    } else if (market === 'hk') {
      // 港股

      // 根据再次核对后的正确港股索引进行修正 (2025-04-15)
      if (dataParts.length >= 46) {
        // 确保港股数据字段足够 (基于最新索引观察)
        quote.name = dataParts[1];
        quote.openPrice = parseFloat(dataParts[5]); // Corrected index: 5 (开盘价)
        quote.prevClosePrice = parseFloat(dataParts[4]); // Corrected index: 4 (昨收价)
        quote.highPrice = parseFloat(dataParts[33]); // 确认索引: 33
        quote.lowPrice = parseFloat(dataParts[34]); // 确认索引: 34
        quote.currentPrice = parseFloat(dataParts[3]); // Corrected index: 3 (当前价)
        quote.volume = parseFloat(dataParts[6]); // Corrected index: 6 (成交量 - 股)
        quote.turnover = parseFloat(dataParts[11]); // 确认索引: 11 (港元)
        quote.changeAmount = parseFloat(dataParts[31]); // 确认索引: 31
        quote.changePercent = parseFloat(dataParts[32]); // 确认索引: 32

        // 修正: HK的PE根据实测应为 39， 38为0
        quote.peRatio = parseFloat(dataParts[39]) || undefined;
        quote.marketCap = parseFloat(dataParts[44]) || undefined; // 确认索引: 44 (亿港元?)

        // 时间戳在 dataParts[30] 格式: "YYYY/MM/DD HH:MM:SS"
        const timeStr = dataParts[30]; // 确认索引: 30
        if (timeStr && timeStr.includes('/') && timeStr.includes(':')) {
          // 检查格式特征
          try {
            // 尝试解析 YYYY/MM/DD HH:MM:SS 格式
            // 注意：腾讯返回的可能是香港时间，这里解析为本地时间
            // Date.parse 可以处理 'YYYY/MM/DD HH:MM:SS'
            const parsedTimestamp = Date.parse(timeStr);
            if (!isNaN(parsedTimestamp)) {
              quote.timestamp = parsedTimestamp;
            } else {
              console.warn(
                `[parseQuoteLine] Failed to parse HK timestamp (NaN): ${timeStr}`
              );
            }
          } catch (e) {
            console.warn(
              `[parseQuoteLine] Error parsing HK timestamp: ${timeStr}`,
              e
            );
            // 保留默认的 Date.now()
          }
        }
      } else {
        console.warn(
          `[parseQuoteLine] Insufficient data fields for HK-share quote: ${codeWithPrefix}`
        );
        return null;
      }
    } else if (market === 'us') {
      // 美股

      // 根据 v_usAAPL 日志重新映射索引
      if (dataParts.length >= 46) {
        // 确保美股数据字段足够 (根据日志观察到的长度)
        quote.name = dataParts[1]; // "苹果"
        quote.currentPrice = parseFloat(dataParts[3]); // "202.52"
        quote.prevClosePrice = parseFloat(dataParts[4]); // "198.15"
        quote.openPrice = parseFloat(dataParts[5]); // "211.44"
        quote.volume = parseFloat(dataParts[6]); // "101352911" (单位: 股)
        quote.highPrice = parseFloat(dataParts[33]); // "212.94"
        quote.lowPrice = parseFloat(dataParts[34]); // "201.16"
        quote.changeAmount = parseFloat(dataParts[31]); // "4.37"
        quote.changePercent = parseFloat(dataParts[32]);
        quote.turnover = parseFloat(dataParts[37]); // "20819141533" (单位: 美元?) - 需要确认
        quote.peRatio = parseFloat(dataParts[39]) || undefined; // "32.15"
        quote.marketCap = parseFloat(dataParts[45]) || undefined; // "30405.56540" (单位: 亿?) - 需要确认

        // 时间戳在 dataParts[30] 格式: "2025-04-14 16:00:02"
        const timeStr = dataParts[30];
        if (timeStr && timeStr.includes(' ')) {
          try {
            // 尝试直接解析 YYYY-MM-DD HH:MM:SS 格式
            // 注意：腾讯返回的可能是美东时间，这里解析为本地时间，可能需要时区转换
            quote.timestamp = new Date(timeStr).getTime();
          } catch (e) {
            console.warn(
              `[parseQuoteLine] Failed to parse US timestamp: ${timeStr}`,
              e
            );
            // 保留默认的 Date.now()
          }
        }
      } else {
        console.warn(
          `[parseQuoteLine] Insufficient data fields for US-share quote: ${codeWithPrefix}`
        );
        return null;
      }
    } else {
      console.warn(
        `[parseQuoteLine] Unknown market type for code: ${codeWithPrefix}`
      );
      return null; // 未知市场类型
    }

    // 基础数据校验
    if (
      quote.code &&
      quote.name &&
      !isNaN(quote.currentPrice!) &&
      !isNaN(quote.changePercent!) &&
      !isNaN(quote.changeAmount!)
    ) {
      return quote as Quote;
    } else {
      console.warn(
        `[parseQuoteLine] Failed to parse quote for ${codeWithPrefix}: Invalid or missing essential data after parsing.`
      );
      return null;
    }
  } catch (parseError) {
    console.error(
      `[parseQuoteLine] Error parsing quote line for ${codeWithPrefix}:`,
      parseError,
      'Line:',
      line
    );
    return null;
  }
}

/**
 * 从腾讯 API 获取实时股票行情数据
 * @param codes - 股票代码数组，例如 ['sh600519', 'hk00700', 'usAAPL']
 * @returns 返回包含 Quote 对象数组的 Promise
 */

export async function fetchQuotes(codes: string[]): Promise<Quote[]> {
  if (!codes || codes.length === 0) {
    console.log('[fetchQuotes] Input codes array is empty.');
    return [];
  }

  // 过滤无效代码格式 (简单示例，可根据需要增强)
  const validCodes = codes.filter((code) => {
    // 特殊处理恒生指数
    if (code === 'hkHSI') {
      return true; // 恒生指数是有效代码
    }
    // 其他代码格式检查
    return /^(sh|sz|hk)\d+$/.test(code) || /^(us)[A-Z.]+$/.test(code);
  });
  if (validCodes.length === 0) {
    console.log('[fetchQuotes] No valid codes found after filtering.');
    return [];
  }

  // 【性能优化】检查缓存，分离已缓存和未缓存的代码
  const cachedQuotes: Quote[] = [];
  const uncachedCodes: string[] = [];

  for (const code of validCodes) {
    const cacheKey = `${QUOTE_CACHE_PREFIX}${code}`;
    const cached = cacheService.get<Quote>(cacheKey);
    if (cached) {
      cachedQuotes.push(cached);
      console.log(`[fetchQuotes] 使用缓存数据: ${code}`);
    } else {
      uncachedCodes.push(code);
    }
  }

  // 如果所有数据都已缓存，直接返回
  if (uncachedCodes.length === 0) {
    console.log(
      `[fetchQuotes] 所有 ${validCodes.length} 个行情数据均从缓存获取`
    );
    return cachedQuotes;
  }

  console.log(
    `[fetchQuotes] 缓存命中: ${cachedQuotes.length}, 需要请求: ${uncachedCodes.length}`
  );

  // 港股 hk00700 是 15 分钟延时行情，r_hk00700 才是实时（字段排布相同）
  const query = uncachedCodes
    .map((code) => (code.startsWith('hk') ? `r_${code}` : code))
    .join(',');
  const url = `${TENCENT_QUOTE_URL}${query}`;
  console.log(`[fetchQuotes] Fetching URL: ${url}`);

  try {
    const response = await axios.get(url, {
      responseType: 'arraybuffer', // Important for correct encoding handling
      headers: {
        Referer: 'http://finance.qq.com', // Mimic browser Referer
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
      },
      timeout: 10000, // 10 seconds timeout
    });

    const decodedBody = iconv.decode(Buffer.from(response.data), 'gb2312');
    const lines = decodedBody.split('\n');
    const parsedQuotes: (Quote | null)[] = lines
      .map(parseQuoteLine)
      .filter((q) => q !== null);

    // 通过 K线基准价格并行计算周/月/年涨跌幅（与云端逻辑一致）
    const quotesWithPrices = parsedQuotes.filter(
      (q) => q && q.currentPrice != null
    );

    if (quotesWithPrices.length > 0) {
      console.log(
        `[fetchQuotes] 并行计算 ${quotesWithPrices.length} 个资产的周期变动...`
      );

      const basePricePromises = quotesWithPrices.map((quote) =>
        basePriceLimiter(async () => {
          const [weekResult, monthResult, yearResult] = await Promise.all([
            getWeekBasePrice(quote!.code),
            getMonthBasePrice(quote!.code),
            getYearBasePrice(quote!.code),
          ]);
          return { quote: quote!, weekResult, monthResult, yearResult };
        })
      );

      const basePriceResults = await Promise.all(basePricePromises);

      const validateBasePrice = (
        quote: Quote,
        basePrice: number | null,
        periodName: string
      ): boolean => {
        if (!basePrice || basePrice <= 0) {
          return false;
        }
        if (basePrice < 0.1) {
          console.warn(
            `[fetchQuotes] ${quote.code} ${periodName}基准价格异常小: ${basePrice}，跳过计算`
          );
          return false;
        }
        const currentPrice = quote.currentPrice!;
        const ratio =
          Math.max(currentPrice, basePrice) / Math.min(currentPrice, basePrice);
        if (ratio > 50) {
          console.warn(
            `[fetchQuotes] ${quote.code} ${periodName}基准价格与当前价格相差过大: 基准=${basePrice}, 当前=${currentPrice}，跳过计算`
          );
          return false;
        }
        return true;
      };

      for (const {
        quote,
        weekResult,
        monthResult,
        yearResult,
      } of basePriceResults) {
        if (
          weekResult &&
          weekResult.price &&
          validateBasePrice(quote, weekResult.price, '周')
        ) {
          const weekChange =
            ((quote.currentPrice! - weekResult.price) / weekResult.price) * 100;
          quote.weeklyChangePercent = parseFloat(weekChange.toFixed(2));
        } else {
          quote.weeklyChangePercent = undefined;
        }

        if (
          monthResult &&
          monthResult.price &&
          validateBasePrice(quote, monthResult.price, '月')
        ) {
          const monthChange =
            ((quote.currentPrice! - monthResult.price) / monthResult.price) *
            100;
          quote.monthlyChangePercent = parseFloat(monthChange.toFixed(2));
        } else {
          quote.monthlyChangePercent = undefined;
        }

        if (
          yearResult &&
          yearResult.price &&
          validateBasePrice(quote, yearResult.price, '年')
        ) {
          const yearChange =
            ((quote.currentPrice! - yearResult.price) / yearResult.price) * 100;
          quote.yearlyChangePercent = parseFloat(yearChange.toFixed(2));
        } else {
          quote.yearlyChangePercent = undefined;
        }
      }
    }

    // 【性能优化】缓存新获取的行情数据
    for (const quote of parsedQuotes) {
      if (quote) {
        const cacheKey = `${QUOTE_CACHE_PREFIX}${quote.code}`;
        cacheService.set(cacheKey, quote, QUOTE_CACHE_TTL);
      }
    }

    console.log(
      `[fetchQuotes] Successfully fetched and processed ${parsedQuotes.length} quotes. 已缓存到内存.`
    );

    // 合并缓存数据和新数据
    const allQuotes = [...cachedQuotes, ...(parsedQuotes as Quote[])];
    return allQuotes;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      console.error(
        `[fetchQuotes] Axios error fetching quotes:`,
        error.message,
        error.config?.url
      );
      if (error.response) {
        // Try to decode error response if it's gbk encoded (though less common for errors)
        try {
          const errorBody = iconv.decode(
            Buffer.from(error.response.data),
            'gb2312'
          );
          console.error(
            '[fetchQuotes] Error response data (decoded):',
            errorBody
          );
        } catch {
          console.error(
            '[fetchQuotes] Error response data (raw, could not decode):',
            error.response.data
          );
        }
      }
    } else {
      console.error('[fetchQuotes] Generic error fetching quotes:', error);
    }
    // 【性能优化】即使出错，也返回已缓存的数据
    if (cachedQuotes.length > 0) {
      console.log(
        `[fetchQuotes] 请求失败，返回 ${cachedQuotes.length} 个缓存数据`
      );
      return cachedQuotes;
    }
    return [];
  }
}

// K线基础URL，路径会动态调整。
// web.ifzq.gtimg.cn 对部分云服务器出口返回腾讯 WAF 拦截页（HTTP 501），
// proxy.finance.qq.com 提供同一接口与同一响应结构；重试时按顺序轮换主机。
export const TENCENT_KLINE_BASE_URLS = [
  'https://proxy.finance.qq.com/ifzqgtimg/appstock/app',
  'https://web.ifzq.gtimg.cn/appstock/app',
];

// A 股复权 /fqkline/get 在部分云主机出口会被 WAF 501；
// 同机 /kline/kline 不复权接口可用，用来算周/月/年涨幅。
export const A_SHARE_FQKLINE_PATH = '/fqkline/get';
export const A_SHARE_PLAIN_KLINE_PATH = '/kline/kline';
const A_SHARE_FQKLINE_BLOCK_TTL = 15 * 60 * 1000;

let aShareFqklineBlockedUntil = 0;

export function resetAShareKlinePathState(): void {
  aShareFqklineBlockedUntil = 0;
}

function isAShareFqklineBlocked(): boolean {
  return Date.now() < aShareFqklineBlockedUntil;
}

function markAShareFqklineBlocked(): void {
  aShareFqklineBlockedUntil = Date.now() + A_SHARE_FQKLINE_BLOCK_TTL;
}

function isAShareMarket(market: string): boolean {
  return market === 'sh' || market === 'sz';
}

function buildKlineParams(
  processedCode: string,
  apiPeriod: string,
  startDate: string | undefined,
  endDate: string | undefined,
  count: number,
  effectiveFq: 'qfq' | 'hfq' | 'none'
): { param: string } {
  const fqParam = effectiveFq === 'none' ? '' : effectiveFq;
  return {
    param: `${processedCode},${apiPeriod},${startDate || ''},${endDate || ''},${count},${fqParam}`,
  };
}

/**
 * 从腾讯 API 获取历史 K 线数据
 * @param code - 股票代码，例如 sh600519
 * @param period - 周期: 'daily', 'weekly', 'monthly' (默认 'daily')
 * @param startDate - 开始日期 (YYYY-MM-DD)，可选
 * @param endDate - 结束日期 (YYYY-MM-DD)，可选
 * @param fq - 复权类型: 'qfq' (前复权), 'hfq' (后复权), 'none' (不复权) (默认 'qfq')
 * @param count - 返回的数据点数量，可选 (默认 400)
 * @returns 返回包含 KlinePoint 对象数组的 Promise
 */
export async function fetchKline(
  code: string,
  period: 'daily' | 'weekly' | 'monthly' | 'yearly' = 'daily',
  startDate?: string, // YYYY-MM-DD
  endDate?: string, // YYYY-MM-DD
  fq: 'qfq' | 'hfq' | 'none' = 'qfq', // 前复权, 后复权, 不复权
  count: number = 400 // 默认获取400个数据点
): Promise<KlinePoint[]> {
  // 性能优化：添加缓存
  const cacheKey = `${KLINE_CACHE_PREFIX}${code}:${period}:${startDate || ''}:${endDate || ''}:${fq}:${count}`;
  const cachedData = cacheService.get<KlinePoint[]>(cacheKey);
  if (cachedData !== null) {
    console.log(`[fetchKline] 从缓存返回 ${code} 的 K 线数据`);
    return cachedData;
  }

  // --- K线 URL 和参数构建 ---
  let apiUrlPath: string;
  let processedCode = code; // 处理后的代码，例如美股加后缀
  let effectiveFq = fq; // 使用有效复权类型变量，避免修改原始输入参数

  // 移除 hkHSI 到 hk800000 的映射 (2025-04-16 根据用户反馈)
  // if (code === 'hkHSI') {
  //   processedCode = 'hk800000';
  //   console.log(`[fetchKline] Special handling for HSI: mapped 'hkHSI' to '${processedCode}'`);
  // }

  const market = processedCode.substring(0, 2);
  // **修正**: 将 usINX 添加到已知美股指数集合中
  const knownUSIndices = new Set(['usDJI', 'usIXIC', 'usSPX', 'usINX']);

  // 1. 处理美股代码后缀
  if (market === 'us') {
    // 仅为非已知指数的美股代码添加 .OQ 后缀
    if (!knownUSIndices.has(code) && !processedCode.includes('.')) {
      console.log(
        `[fetchKline] Adding .OQ suffix for non-index US code: ${code}`
      );
      processedCode = `${processedCode}.OQ`;
    } else if (knownUSIndices.has(code)) {
      console.log(
        `[fetchKline] Using original code (no suffix) for known US index: ${code}`
      );
      // 确保 processedCode 使用原始代码
      processedCode = code;
    }
  }

  // 2. 根据市场、周期和复权类型选择 URL 路径 (基于验证文档 2025-04-16)
  if (isAShareMarket(market)) {
    if (isAShareFqklineBlocked()) {
      apiUrlPath = A_SHARE_PLAIN_KLINE_PATH;
      effectiveFq = 'none';
    } else {
      apiUrlPath = A_SHARE_FQKLINE_PATH;
    }
  } else if (market === 'hk') {
    // 港股: 不复权用 /fqkline/get, 复权用 /hkfqkline/get
    if (fq === 'qfq' || fq === 'hfq') {
      apiUrlPath = '/hkfqkline/get';
    } else {
      apiUrlPath = '/fqkline/get'; // 港股不复权
      effectiveFq = 'none'; // 明确设置为 none
    }
  } else if (market === 'us') {
    // 美股: 必须使用 /usfqkline/get 路径和 qfq 复权类型获取历史 K 线
    console.log(
      `[fetchKline] US market requested for ${code}. Forcing path to '/usfqkline/get' and fq to 'qfq' as per verified documentation.`
    );
    apiUrlPath = '/usfqkline/get';
    effectiveFq = 'qfq'; // 强制前复权
  } else {
    console.error(`[fetchKline] Unknown market type for kline: ${market}`);
    return [];
  }

  // 3. 映射周期参数
  let apiPeriod: string;
  switch (period) {
    case 'weekly':
      apiPeriod = 'week';
      break;
    case 'monthly':
      apiPeriod = 'month';
      break;
    case 'yearly':
      apiPeriod = 'year';
      break;
    case 'daily':
    default:
      apiPeriod = 'day';
      break;
  }

  // 4. 构建 param 参数 (遵循用户提供格式)
  let params = buildKlineParams(
    processedCode,
    apiPeriod,
    startDate,
    endDate,
    count,
    effectiveFq
  );
  // REMOVED: console.log(`[fetchKline PARAMS] processedCode: ${processedCode}, effectiveFq: ${effectiveFq}, apiPeriod: ${apiPeriod}, url: ${fullApiUrl}, params: ${JSON.stringify(params)}`);

  // 增加重试逻辑
  const maxRetries = 3; // 最大重试次数
  let retryCount = 0;

  while (retryCount <= maxRetries) {
    const fullApiUrl = `${
      TENCENT_KLINE_BASE_URLS[retryCount % TENCENT_KLINE_BASE_URLS.length]
    }${apiUrlPath}`;
    console.log(
      `[fetchKline] Fetching URL: ${fullApiUrl} with params: ${params.param}`
    );
    try {
      const response = await axios.get(fullApiUrl, {
        // 使用动态构建的完整 URL
        params,
        headers: {
          Referer: 'http://finance.qq.com',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
        },
        timeout: 8000,
      });

      // 处理Buffer响应
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let responseData: any;
      if (Buffer.isBuffer(response.data)) {
        console.log(
          `[fetchKline] Detected Buffer response, attempting to decode for ${code}`
        );
        try {
          // 尝试用iconv-lite解码Buffer
          const decodedStr = iconv.decode(response.data, 'gbk');
          responseData = JSON.parse(decodedStr);
          console.log(
            `[fetchKline] Successfully decoded Buffer response for ${code}`
          );
        } catch (decodeError) {
          console.warn(
            `[fetchKline] Failed to decode Buffer response for ${code}, treating as raw:`,
            decodeError
          );
          // 如果解码失败，尝试其他编码或直接返回空
          return [];
        }
      } else {
        responseData = response.data;
      }

      // 记录详细响应数据（始终记录以便调试）
      console.log(
        `[fetchKline] Processed response for ${code} (period: ${period}, fq: ${effectiveFq}):`,
        JSON.stringify(responseData, null, 2).substring(0, 1000) + '...'
      );

      // 改进错误检测逻辑
      if (!responseData || typeof responseData !== 'object') {
        console.error(
          `[fetchKline] Invalid response format for ${code}: not an object`
        );
        retryCount++;
        if (retryCount <= maxRetries) {
          console.log(
            `[fetchKline] Retrying (${retryCount}/${maxRetries}) due to invalid response format...`
          );
          await new Promise((resolve) =>
            setTimeout(resolve, 2000 * retryCount)
          );
          continue;
        }
        return [];
      }

      if (responseData.code === undefined || responseData.code === null) {
        console.error(`[fetchKline] Response has no code field for ${code}`);
        retryCount++;
        if (retryCount <= maxRetries) {
          console.log(
            `[fetchKline] Retrying (${retryCount}/${maxRetries}) due to missing code field...`
          );
          await new Promise((resolve) =>
            setTimeout(resolve, 2000 * retryCount)
          );
          continue;
        }
        return [];
      }

      if (responseData.code !== 0) {
        console.error(
          `[fetchKline] Error from Tencent API for ${code}: ${responseData.msg || 'Unknown error'} (code: ${responseData.code})`
        );
        return [];
      }

      // 检查data字段是否存在
      if (!responseData.data) {
        console.error(`[fetchKline] No data field in response for ${code}`);
        return [];
      }

      // 更灵活地探测数据结构 - 首先查找可能的数据容器
      const dataContainer = responseData.data?.[processedCode];
      if (!dataContainer) {
        console.error(
          `[fetchKline] No data container found for code ${processedCode} in response`
        );
        console.log(
          `[fetchKline] Available codes in response data:`,
          Object.keys(responseData.data)
        );
        return [];
      }

      // 尝试多种可能的数据路径
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let klineRawData: any[] | undefined;

      // **修改：兼容处理复权和非复权数据**
      // 构建可能的字段路径
      const possibleFieldKeys: string[] = [];

      // 根据复权类型和周期构建可能的字段名
      if (effectiveFq === 'qfq') {
        // 使用 effectiveFq
        // 特殊处理年K：A股 /fqkline/get 返回 'year' 而非 'qfqyear'，港股/美股返回 'qfqyear'
        if (apiPeriod === 'year' && (market === 'sh' || market === 'sz')) {
          possibleFieldKeys.push('year'); // A股年K前复权键名为 year
        } else {
          possibleFieldKeys.push(`qfq${apiPeriod}`); // 首选前复权字段: qfqday, qfqweek, qfqmonth, qfqyear
        }
      } else if (effectiveFq === 'hfq') {
        // 使用 effectiveFq
        possibleFieldKeys.push(`hfq_${apiPeriod}`); // 首选后复权字段: hfq_day, hfq_week, hfq_month
      }

      // 始终将非复权字段作为备选
      possibleFieldKeys.push(apiPeriod); // 备选非复权字段: day, week, month, year

      // 依次尝试所有可能的字段路径
      console.log(
        `[fetchKline] Trying field keys for ${code}: ${possibleFieldKeys.join(', ')}`
      ); // 打印尝试的字段
      for (const fieldKey of possibleFieldKeys) {
        if (Array.isArray(dataContainer[fieldKey])) {
          klineRawData = dataContainer[fieldKey];
          console.log(
            `[fetchKline] Found valid kline data in field '${fieldKey}' for ${code}`
          );
          break; // 找到有效数据，停止尝试
        } else {
          console.log(
            `[fetchKline] Field '${fieldKey}' not found or not an array for ${code}.`
          ); // 打印未找到的字段
        }
      }

      // 如果所有路径都不存在有效数据
      if (!klineRawData || !Array.isArray(klineRawData)) {
        console.error(
          `[fetchKline] Invalid or empty kline data structure received for ${code}, period ${period}, fq ${fq}`
        );
        console.log(
          `[fetchKline] Tried field keys: ${possibleFieldKeys.join(', ')}`
        );

        // 记录可用的字段
        if (dataContainer) {
          console.log(
            `[fetchKline] Available keys under data.${processedCode}:`,
            Object.keys(dataContainer)
          );
        }

        // 增加重试计数并尝试重试
        retryCount++;

        if (retryCount <= maxRetries) {
          console.log(
            `[fetchKline] Retrying (${retryCount}/${maxRetries}) after pause...`
          );
          await new Promise((resolve) =>
            setTimeout(resolve, 2000 * retryCount)
          ); // 递增延迟
          continue;
        }

        return []; // 达到最大重试次数后返回空数组
      }

      const klinePoints: KlinePoint[] = klineRawData
        .map((item): KlinePoint | null => {
          // TYPE FIX
          // 腾讯 K 线数据字段索引:
          // 0: date (YYYY-MM-DD)
          // 1: open
          // 2: close
          // 3: high
          // 4: low
          // 5: volume (股数)
          // ... 其他字段可能存在
          if (!item || item.length < 6) {
            console.warn(
              `[fetchKline] Skipping invalid kline data point for ${code}:`,
              item
            );
            return null; // 返回 null，后续过滤
          }

          // Corrected return object without the misplaced log
          return {
            date: item[0],
            open: parseFloat(item[1]),
            close: parseFloat(item[2]),
            high: parseFloat(item[3]),
            low: parseFloat(item[4]),
            volume: parseInt(item[5], 10),
          };
        })
        .filter(
          (p): p is KlinePoint =>
            p !== null &&
            !!p.date &&
            !isNaN(p.open) &&
            !isNaN(p.close) &&
            !isNaN(p.high) &&
            !isNaN(p.low) &&
            !isNaN(p.volume)
        ); // 过滤掉无效的数据点 + TYPE GUARD

      // 如果提供了 startDate 或 endDate，在这里进行过滤
      // 注意：腾讯返回的数据通常是从近到远排序，过滤前确认顺序或排序
      // 假设返回的是从远到近排序，如果不是，需要先排序
      // klinePoints.sort((a, b) => a.date.localeCompare(b.date)); // 如果需要按日期升序排序

      console.log(
        `[fetchKline] Parsed ${klinePoints.length} kline points initially for ${code}.`
      ); // 打印解析数量

      let filteredPoints = klinePoints;

      if (startDate) {
        filteredPoints = filteredPoints.filter((p) => p?.date >= startDate);
      }

      if (endDate) {
        filteredPoints = filteredPoints.filter((p) => p?.date <= endDate);
      }

      console.log(
        `[fetchKline] Successfully fetched and parsed ${klinePoints.length} kline points for ${code}, filtered to ${filteredPoints.length} points.`
      );

      // 性能优化：缓存成功获取的数据
      cacheService.set(
        cacheKey,
        filteredPoints as KlinePoint[],
        KLINE_CACHE_TTL
      );

      // REMOVED: console.log(`[fetchKline EXIT] Returning ${filteredPoints.length} points for ${code}`);
      return filteredPoints as KlinePoint[];
    } catch (error) {
      if (axios.isAxiosError(error)) {
        console.error(
          `[fetchKline] Axios error fetching kline for ${code}:`,
          error.message,
          error.config?.url
        );
        if (error.response) {
          console.error(
            '[fetchKline] Error response status:',
            error.response.status
          );
          console.error(
            '[fetchKline] Error response data:',
            error.response.data
          ); // K线接口通常返回JSON，直接打印
        } else if (error.request) {
          console.error(
            '[fetchKline] No response received for kline request:',
            error.request
          );
        }
      } else {
        console.error(
          `[fetchKline] Generic error fetching kline for ${code}:`,
          error
        );
      }

      retryCount++;

      const wafBlocked =
        axios.isAxiosError(error) && error.response?.status === 501;
      if (wafBlocked) {
        if (retryCount >= TENCENT_KLINE_BASE_URLS.length) {
          if (isAShareMarket(market) && apiUrlPath === A_SHARE_FQKLINE_PATH) {
            apiUrlPath = A_SHARE_PLAIN_KLINE_PATH;
            effectiveFq = 'none';
            params = buildKlineParams(
              processedCode,
              apiPeriod,
              startDate,
              endDate,
              count,
              effectiveFq
            );
            markAShareFqklineBlocked();
            retryCount = 0;
            console.warn(
              `[fetchKline] A-share fqkline WAF-blocked; falling back to ${A_SHARE_PLAIN_KLINE_PATH} for ${code}`
            );
            continue;
          }
          console.error(
            `[fetchKline] All kline hosts WAF-blocked (501) for ${code}; fail-fast`
          );
          cacheService.set(cacheKey, [], KLINE_WAF_CACHE_TTL);
          return [];
        }
        console.log(
          `[fetchKline] WAF 501 on host, switching immediately (${retryCount}/${TENCENT_KLINE_BASE_URLS.length})`
        );
        continue;
      }

      if (retryCount <= maxRetries) {
        console.log(
          `[fetchKline] Retrying (${retryCount}/${maxRetries}) after pause...`
        );
        await new Promise((resolve) => setTimeout(resolve, 2000 * retryCount));
        continue;
      }

      return [];
    }
  } // End of while loop

  // Should not be reached if loop logic is correct, but satisfies TS compiler
  console.error(
    `[fetchKline EXIT] Unexpected exit after retry loop for ${code}.`
  );
  return [];
}

// 分时数据缓存配置
const INTRADAY_CACHE_PREFIX = 'intraday:';
const INTRADAY_CACHE_TTL = 20 * 1000; // 20秒缓存
const US_INTRADAY_INDICES: Record<string, string> = {
  usDJI: 'us.DJI',
  usIXIC: 'us.IXIC',
  usINX: 'us.INX',
  usSPX: 'us.INX',
};

export interface IntradayPoint {
  time: string; // HH:MM（交易所当地时间）
  price: number;
  cumulativeVolume: number; // 当日累计成交量
}

export interface IntradayData {
  code: string;
  date: string | null; // YYYY-MM-DD，交易所当地日期
  points: IntradayPoint[];
}

/**
 * 从腾讯 API 获取当日分时数据（每分钟一个点）
 * A 股/港股走 /minute/query，美股走 /UsMinute/query（三大指数需映射为 us.DJI 形式）
 * @param code - 股票代码，例如 sh600519, hk00700, usPDD, usDJI
 */
export async function fetchIntraday(code: string): Promise<IntradayData> {
  const cacheKey = `${INTRADAY_CACHE_PREFIX}${code}`;
  const cached = cacheService.get<IntradayData>(cacheKey);
  if (cached) return cached;

  const isUS = code.startsWith('us');
  const processedCode = US_INTRADAY_INDICES[code] ?? code;
  const apiPath = isUS ? '/UsMinute/query' : '/minute/query';
  const empty: IntradayData = { code, date: null, points: [] };

  for (const baseUrl of TENCENT_KLINE_BASE_URLS) {
    try {
      const response = await axios.get(`${baseUrl}${apiPath}`, {
        params: { code: processedCode },
        headers: {
          Referer: 'http://finance.qq.com',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
        },
        timeout: 8000,
      });
      const container = response.data?.data?.[processedCode]?.data;
      if (response.data?.code !== 0 || !Array.isArray(container?.data)) {
        console.warn(
          `[fetchIntraday] Unexpected response for ${code} from ${baseUrl}`
        );
        continue;
      }

      // 每行形如 "0930 1354.98 1537 208260426.00"：时间 价格 累计成交量 [累计成交额]
      const points = (container.data as string[])
        .map((line): IntradayPoint | null => {
          const [hhmm, price, volume] = line.trim().split(/\s+/);
          if (!/^\d{4}$/.test(hhmm ?? '')) return null;
          const parsedPrice = parseFloat(price);
          if (!(parsedPrice > 0)) return null;
          return {
            time: `${hhmm.slice(0, 2)}:${hhmm.slice(2)}`,
            price: parsedPrice,
            cumulativeVolume: parseFloat(volume) || 0,
          };
        })
        .filter((p): p is IntradayPoint => p !== null);

      const rawDate = String(container.date ?? '');
      const result: IntradayData = {
        code,
        date: /^\d{8}$/.test(rawDate)
          ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6)}`
          : null,
        points,
      };
      cacheService.set(cacheKey, result, INTRADAY_CACHE_TTL);
      return result;
    } catch (error) {
      console.error(
        `[fetchIntraday] Error fetching intraday for ${code} from ${baseUrl}:`,
        axios.isAxiosError(error) ? error.message : error
      );
    }
  }
  return empty;
}

export const fetchMarketQuotes = fetchQuotes;
