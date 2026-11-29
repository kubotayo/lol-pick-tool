import { describe, it, expect } from 'vitest';
import { RateLimiter, parseRateLimits, WINDOW_MARGIN_MS } from './rateLimiter';

describe('parseRateLimits', () => {
  // API-19
  it.each([
    ['100:120,20:1', [{ limit: 100, seconds: 120 }, { limit: 20, seconds: 1 }]],
    ['2000:10', [{ limit: 2000, seconds: 10 }]],
    [' 500:10 , 30000:600 ', [{ limit: 500, seconds: 10 }, { limit: 30000, seconds: 600 }]],
  ])('%j を読む', (header, expected) => {
    expect(parseRateLimits(header)).toEqual(expected);
  });

  // API-20
  it.each([[null], [''], ['abc'], ['100'], ['100:120:5'], ['0:10'], ['100:0'], ['100:120,'], ['1.5:10'], ['-1:10']])(
    '読めない値 %j は null にする', header => {
      expect(parseRateLimits(header)).toBeNull();
    });
});

describe('RateLimiter', () => {
  // API-21
  it('上限が空なら、何回送った後でも、今の時刻をそのまま返す', () => {
    const limiter = new RateLimiter();
    limiter.record(5000);
    limiter.record(5000);
    expect(limiter.nextAllowedAt(5000)).toBe(5000);
  });

  // API-22
  it('1回も送っていなければ、今の時刻を返す', () => {
    const limiter = new RateLimiter([{ limit: 100, seconds: 120 }]);
    expect(limiter.nextAllowedAt(7000)).toBe(7000);
  });

  // API-23
  it('前に送った時刻から「期間 ÷ 回数」の1ミリ秒前・ちょうど・1ミリ秒後', () => {
    const limiter = new RateLimiter([{ limit: 100, seconds: 120 }]);
    limiter.record(10_000);
    expect(limiter.nextAllowedAt(11_199)).toBe(11_200);
    expect(limiter.nextAllowedAt(11_200)).toBe(11_200);
    expect(limiter.nextAllowedAt(11_201)).toBe(11_201);
  });

  // API-24
  it('上限が複数あるときは、最も長い間隔を使う', () => {
    const limiter = new RateLimiter([{ limit: 20, seconds: 1 }, { limit: 100, seconds: 120 }]);
    limiter.record(0);
    expect(limiter.nextAllowedAt(0)).toBe(1200);
  });

  // API-25
  it('間隔が割り切れないときは、ミリ秒に切り上げる', () => {
    const limiter = new RateLimiter([{ limit: 3, seconds: 1 }]);
    limiter.record(0);
    expect(limiter.nextAllowedAt(0)).toBe(334);
  });

  // API-26
  it('limit 回送った後は、limit 回前の時刻から「期間＋余裕」が過ぎるまで待つ（limit - 1 回では待たない）', () => {
    // 3回/10秒。間隔は 3,334ミリ秒
    const limiter = new RateLimiter([{ limit: 3, seconds: 10 }]);
    limiter.record(0);
    limiter.record(4000);
    // 2回（limit - 1）: 間隔だけ
    expect(limiter.nextAllowedAt(8000)).toBe(8000);
    limiter.record(8000);
    // 3回（limit）: 1回目（0）から 10秒＋余裕
    expect(WINDOW_MARGIN_MS).toBe(1000);
    expect(limiter.nextAllowedAt(9000)).toBe(11_334);
    // 間隔（8000 + 3334 = 11334）より「期間＋余裕」（0 + 11000）が短いので、間隔のほうになる。期間のほうが長い場合も確かめる
    const burst = new RateLimiter([{ limit: 3, seconds: 10 }]);
    burst.record(0);
    burst.record(3334);
    burst.record(6668);
    expect(burst.nextAllowedAt(10_002)).toBe(11_000);
  });

  // API-27
  it('上限を置き換えると、次からは新しい上限で決める', () => {
    const limiter = new RateLimiter([{ limit: 100, seconds: 120 }]);
    limiter.record(0);
    limiter.setWindows([{ limit: 500, seconds: 10 }]);
    expect(limiter.nextAllowedAt(0)).toBe(20);
  });

  // API-28
  it('上限の回数が増えても、置き換える前に送った分を数える', () => {
    const limiter = new RateLimiter([{ limit: 2, seconds: 10 }]);
    limiter.record(0);
    limiter.record(5000);
    limiter.setWindows([{ limit: 3, seconds: 10 }]);
    limiter.record(8334);
    // 3回前（0）から 10秒＋余裕（11000）より、間隔（8334 + 3334 = 11668）のほうが長い
    expect(limiter.nextAllowedAt(8334)).toBe(11_668);
    limiter.record(11_668);
    // 3回前は、置き換える前に送った 5000 → 16000。置き換える前の記録を捨てていると、間隔の 15002 になる
    expect(limiter.nextAllowedAt(11_668)).toBe(16_000);
  });
});
