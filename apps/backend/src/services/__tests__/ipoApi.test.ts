import axios from 'axios';
import {
  clearIpoCache,
  fetchAshareIpos,
  getBeijingToday,
  normalizeIpoRow,
} from '../ipoApi';

jest.mock('axios');

const mockedAxiosGet = axios.get as jest.Mock;

describe('ipoApi', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearIpoCache();
  });

  it('computes Beijing date even when server timezone is UTC', () => {
    // 2026-12-08T17:30:00Z is 2026-12-09 01:30:00 in Asia/Shanghai
    expect(getBeijingToday(new Date('2026-12-08T17:30:00.000Z'))).toBe(
      '2026-12-09'
    );
    expect(getBeijingToday(new Date('2026-12-08T15:59:59.000Z'))).toBe(
      '2026-12-08'
    );
  });

  it('normalizes all five A-share boards accurately', () => {
    const star = normalizeIpoRow({
      SECUCODE: '688815.SH',
      SECURITY_CODE: '688815',
      APPLY_CODE: '787815',
      SECURITY_NAME: '羲禾科技',
      APPLY_DATE: '2026-12-16 00:00:00',
      BALLOT_PAY_DATE: '2026-12-18 00:00:00',
      MARKET: '上交所科创板',
      MARKET_TYPE: '科创板',
      ISSUE_PRICE: null,
      INDUSTRY_PE: 61.9,
      ONLINE_APPLY_UPPER: 7500,
      TOP_APPLY_MARKETCAP: 7.5,
    });
    expect(star).toMatchObject({
      board: 'star',
      boardLabel: '科创板',
      applyCode: '787815',
      applyDate: '2026-12-16',
      payDate: '2026-12-18',
      issuePrice: null,
      industryPe: 61.9,
      topMarketCapWan: 7.5,
      cashFreeze: false,
    });

    // Eastmoney sometimes tags ChiNext as 深交所其他 in MARKET_TYPE_NEW
    const chinext = normalizeIpoRow({
      SECUCODE: '301639.SZ',
      SECURITY_CODE: '301639',
      APPLY_CODE: '301639',
      SECURITY_NAME: '优邦科技',
      APPLY_DATE: '2026-12-10 00:00:00',
      BALLOT_PAY_DATE: '2026-12-14 00:00:00',
      MARKET: '深交所创业板',
      MARKET_TYPE: '非科创板',
      MARKET_TYPE_NEW: '深交所其他',
      TOP_APPLY_MARKETCAP: 6.5,
    });
    expect(chinext).toMatchObject({
      board: 'chinext',
      boardLabel: '创业板',
      cashFreeze: false,
      topMarketCapWan: 6.5,
    });

    const bse = normalizeIpoRow({
      SECUCODE: '920097.BJ',
      SECURITY_CODE: '920097',
      APPLY_CODE: '920097',
      SECURITY_NAME: '泓毅股份',
      APPLY_DATE: '2026-12-09 00:00:00',
      BALLOT_PAY_DATE: null,
      MARKET: null,
      MARKET_TYPE: '北交所',
      ISSUE_PRICE: 13.49,
      AFTER_ISSUE_PE: 9.76,
      TOP_APPLY_MARKETCAP: 3087.1865,
    });
    expect(bse).toMatchObject({
      board: 'bse',
      boardLabel: '北交所',
      cashFreeze: true,
      payDate: null,
      topMarketCapWan: null,
      issuePrice: 13.49,
      issuePe: 9.76,
    });

    const shMain = normalizeIpoRow({
      SECUCODE: '601091.SH',
      SECURITY_CODE: '601091',
      APPLY_CODE: '780091',
      SECURITY_NAME: '沈鼓集团',
      APPLY_DATE: '2026-09-08 00:00:00',
      MARKET: '上交所主板',
      TOP_APPLY_MARKETCAP: 65,
    });
    expect(shMain?.board).toBe('sh_main');
    expect(shMain?.boardLabel).toBe('沪主板');

    const szMain = normalizeIpoRow({
      SECUCODE: '001381.SZ',
      SECURITY_CODE: '001381',
      APPLY_CODE: '001381',
      SECURITY_NAME: '皇冠新材',
      APPLY_DATE: '2026-10-19 00:00:00',
      MARKET: '深交所主板',
      TOP_APPLY_MARKETCAP: 13.5,
    });
    expect(szMain?.board).toBe('sz_main');
    expect(szMain?.boardLabel).toBe('深主板');
  });

  it('caches results for 15 minutes and falls back to stale cache on failure', async () => {
    mockedAxiosGet.mockResolvedValueOnce({
      data: {
        result: {
          data: [
            {
              SECUCODE: '688815.SH',
              SECURITY_CODE: '688815',
              APPLY_CODE: '787815',
              SECURITY_NAME: '羲禾科技',
              APPLY_DATE: '2026-12-16 00:00:00',
              MARKET: '上交所科创板',
            },
            {
              SECUCODE: '301639.SZ',
              SECURITY_CODE: '301639',
              APPLY_CODE: '301639',
              SECURITY_NAME: '优邦科技',
              APPLY_DATE: '2026-12-10 00:00:00',
              MARKET: '深交所创业板',
            },
          ],
        },
      },
    });

    const t0 = new Date('2026-12-08T07:00:00.000Z');
    const first = await fetchAshareIpos(t0);
    expect(first.stale).toBe(false);
    expect(first.today).toBe('2026-12-08');
    // Sorted ascending by applyDate
    expect(first.items.map((item) => item.name)).toEqual([
      '优邦科技',
      '羲禾科技',
    ]);

    // Within 15m TTL: served from cache without calling axios again
    const second = await fetchAshareIpos(new Date('2026-12-08T07:10:00.000Z'));
    expect(mockedAxiosGet).toHaveBeenCalledTimes(1);
    expect(second.stale).toBe(false);

    // After 15m TTL with upstream error: serves stale cache cleanly
    mockedAxiosGet.mockRejectedValueOnce(new Error('network timeout'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const third = await fetchAshareIpos(new Date('2026-12-08T07:20:00.000Z'));
    warnSpy.mockRestore();
    expect(mockedAxiosGet).toHaveBeenCalledTimes(2);
    expect(third.stale).toBe(true);
    expect(third.items).toHaveLength(2);
  });
});
