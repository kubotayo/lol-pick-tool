import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RiotClient, REQUEST_TIMEOUT_MS, MAX_RETRY_AFTER_SECONDS, maskUrl, parseRetryAfter } from './riotClient';

// 応答ヘッダーの偽物。名前は小文字で渡す。ないヘッダーは null を返す（本物の Headers と同じ）
const fakeHeaders = (values: Record<string, string> = {}) => ({ get: (name: string) => values[name.toLowerCase()] ?? null });

type FakeResponse = number | { status: number; headers: Record<string, string> };

// fetch を偽物に差し替え、呼ばれた時刻（偽のタイマーの時刻）と URL を記録する
// responses の順に応答し（数字はステータスだけ。ヘッダーなし）、使い切ったら 200（ヘッダーなし）を返す
function stubFetch(responses: FakeResponse[] = []) {
  const queue = [...responses];
  const calls: Array<{ url: string; at: number }> = [];
  const fetchMock = vi.fn(async (url: string) => {
    calls.push({ url, at: Date.now() });
    const next = queue.shift() ?? 200;
    const status = typeof next === 'number' ? next : next.status;
    return {
      ok:         status >= 200 && status < 300,
      status,
      statusText: status === 429 ? 'Too Many Requests' : String(status),
      headers:    fakeHeaders(typeof next === 'number' ? {} : next.headers),
      json:       async () => ({}),
    };
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, calls };
}

// 呼び出しの間隔（ミリ秒）
const gaps = (calls: Array<{ at: number }>) => calls.slice(1).map((c, i) => c.at - calls[i].at);

describe('RiotClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('RIOT_API_KEY', 'test-key');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // ENV-04
  it('存在しないプラットフォームはエラーにする', () => {
    expect(() => new RiotClient('xx1')).toThrow('不明なプラットフォーム: xx1');
  });

  it('APIキーの確認で 403 が返ったら、キーの失効を示すエラーにする', async () => {
    stubFetch([403]);
    const client = new RiotClient('jp1');

    const done = client.validateApiKey();
    const assertion = expect(done).rejects.toThrow('Riot APIキーが無効または失効しています');
    await vi.runAllTimersAsync();
    await assertion;
  });

  // ENV-13
  it('RIOT_API_KEY が未設定ならエラーにし、Riot API を呼ばない', () => {
    const { fetchMock } = stubFetch();
    vi.stubEnv('RIOT_API_KEY', '');
    expect(() => new RiotClient('jp1')).toThrow('RIOT_API_KEY が設定されていません');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // INIT-02（誤ったキー）
  it('APIキーの確認で 401 が返っても、キーの失効を示すエラーにする', async () => {
    stubFetch([401]);
    const client = new RiotClient('jp1');

    const done = client.validateApiKey();
    const assertion = expect(done).rejects.toThrow('Riot APIキーが無効または失効しています');
    await vi.runAllTimersAsync();
    await assertion;
  });

  // API-08
  it('応答が10秒ないときは時間切れのエラーにし、再試行しない', async () => {
    const calls: number[] = [];
    // 応答を返さず、中断（signal）されたら失敗する fetch
    vi.stubGlobal('fetch', vi.fn((_url: string, init: { signal: AbortSignal }) => {
      calls.push(Date.now());
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }));
    const client = new RiotClient('jp1');
    const startedAt = Date.now();

    const done = client.getMatch('JP1_1');
    const assertion = expect(done).rejects.toThrow('Riot API タイムアウト: 10秒以内に応答がありません');
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS - 1);
    expect(calls).toHaveLength(1);
    await vi.runAllTimersAsync();
    await assertion;

    expect(calls).toHaveLength(1);
    expect(REQUEST_TIMEOUT_MS).toBe(10_000);
    expect(Date.now() - startedAt).toBe(REQUEST_TIMEOUT_MS);
  });

  // API-08（本文の読み込みで止まる場合）
  it('ヘッダーの後、本文が10秒で届かないときも時間切れのエラーにする', async () => {
    const calls: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { signal: AbortSignal }) => {
      calls.push(Date.now());
      return {
        ok: true, status: 200, statusText: 'OK', headers: fakeHeaders(),
        // 本文は届かず、中断（signal）されたら失敗する
        json: () => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
      };
    }));
    const client = new RiotClient('jp1');
    const startedAt = Date.now();

    const done = client.getMatch('JP1_1');
    const assertion = expect(done).rejects.toThrow('Riot API タイムアウト: 10秒以内に応答がありません');
    await vi.runAllTimersAsync();
    await assertion;

    expect(calls).toHaveLength(1);
    expect(Date.now() - startedAt).toBe(REQUEST_TIMEOUT_MS);
  });

  // API-09
  it('エラー文の URL の PUUID は先頭8文字だけにする', async () => {
    const puuid = 'abcdefgh' + 'X'.repeat(70);
    stubFetch([404]);
    const client = new RiotClient('jp1');

    const done = client.getMatchIds(puuid);
    const assertion = expect(done).rejects.toThrow('/by-puuid/abcdefgh.../ids?queue=420&count=20');
    await vi.runAllTimersAsync();
    await assertion;
    await expect(done).rejects.not.toThrow(puuid);
    expect(maskUrl('https://asia.api.riotgames.com/lol/match/v5/matches/JP1_1')).toBe('https://asia.api.riotgames.com/lol/match/v5/matches/JP1_1');
  });

  // API-01
  it('最初のリクエストは待たずに送り、続けて呼ぶと、送った時刻の間隔が 1.2秒になる（応答ヘッダーに上限がないとき）', async () => {
    const { calls } = stubFetch();
    const client = new RiotClient('jp1');
    const startedAt = Date.now();

    // バッチと同じく、前の応答を待ってから次を呼ぶ
    const done = (async () => {
      await client.getMatch('JP1_1');
      await client.getMatch('JP1_2');
      await client.getMatch('JP1_3');
    })();
    await vi.advanceTimersByTimeAsync(1199);
    expect(calls).toHaveLength(1);
    await vi.runAllTimersAsync();
    await done;

    expect(calls).toHaveLength(3);
    expect(calls[0].at - startedAt).toBe(0);
    expect(gaps(calls)).toEqual([1200, 1200]);
  });

  // API-02
  // 429 の応答の上限を 500回/10秒（間隔 20ミリ秒）にして、再試行の待ちが間隔に隠れないようにする
  const FAST = { 'x-app-rate-limit': '500:10' };

  it('429 が1回（Retry-After なし）なら、1秒待って再試行し、成功する', async () => {
    const { calls } = stubFetch([{ status: 429, headers: FAST }]);
    const client = new RiotClient('jp1');

    const done = client.getMatch('JP1_1');
    await vi.runAllTimersAsync();

    await expect(done).resolves.toEqual({});
    expect(calls).toHaveLength(2);
    expect(gaps(calls)).toEqual([1000]);
  });

  // API-02（間隔のほうが長いとき）
  it('再試行の待ち（1秒）より間隔（1.2秒）のほうが長いときは、前のリクエストから 1.2秒あけて再試行する', async () => {
    const { calls } = stubFetch([429]);
    const client = new RiotClient('jp1');

    const done = client.getMatch('JP1_1');
    await vi.runAllTimersAsync();

    await expect(done).resolves.toEqual({});
    expect(gaps(calls)).toEqual([1200]);
  });

  // API-03
  it('429 が4回（Retry-After なし）なら、1・2・4・8秒待って再試行し、成功する', async () => {
    const { calls } = stubFetch([429, 429, 429, 429].map(status => ({ status, headers: FAST })));
    const client = new RiotClient('jp1');

    const done = client.getMatch('JP1_1');
    await vi.runAllTimersAsync();

    await expect(done).resolves.toEqual({});
    expect(calls).toHaveLength(5);
    expect(gaps(calls)).toEqual([1000, 2000, 4000, 8000]);
  });

  // API-04
  it('429 が5回続いたら、再試行をやめてエラーにする', async () => {
    const { calls } = stubFetch([429, 429, 429, 429, 429, 200]);
    const client = new RiotClient('jp1');

    const done = client.getMatch('JP1_1');
    const assertion = expect(done).rejects.toMatchObject({ status: 429 });
    await vi.runAllTimersAsync();
    await assertion;

    expect(calls).toHaveLength(5);
  });

  // API-05
  it.each([404, 500])('%i など 429 以外のエラーは再試行しない', async status => {
    const { calls } = stubFetch([status]);
    const client = new RiotClient('jp1');

    const done = client.getMatch('JP1_1');
    const assertion = expect(done).rejects.toMatchObject({ status });
    await vi.runAllTimersAsync();
    await assertion;

    expect(calls).toHaveLength(1);
  });

  // API-05（URL に "429" を含む場合。以前はメッセージの文字列で判定していたため再試行していた）
  it('試合IDに "429" を含む試合の 404 も再試行しない', async () => {
    const { calls } = stubFetch([404]);
    const client = new RiotClient('jp1');

    const done = client.getMatch('JP1_4290000');
    const assertion = expect(done).rejects.toMatchObject({ status: 404 });
    await vi.runAllTimersAsync();
    await assertion;

    expect(calls).toHaveLength(1);
  });

  // API-06
  it('jp1 では LEAGUE-V4 を jp1、MATCH-V5 を asia のホストに送る', async () => {
    const { calls } = stubFetch();
    const client = new RiotClient('jp1');

    // 送る順をそろえるため、1つずつ呼ぶ（同時に呼ぶと、上限がホストごとに別なので、jp1 と asia が交互に送られる）
    const done = (async () => {
      await client.getLeagueEntries('RANKED_SOLO_5x5', 'PLATINUM', 'IV');
      await client.getApexLeague('RANKED_SOLO_5x5', 'master');
      await client.getMatchIds('puuid-1');
      await client.getMatch('JP1_1');
    })();
    await vi.runAllTimersAsync();
    await done;

    const hosts = calls.map(c => new URL(c.url).host);
    expect(hosts).toEqual([
      'jp1.api.riotgames.com', 'jp1.api.riotgames.com',
      'asia.api.riotgames.com', 'asia.api.riotgames.com',
    ]);
    expect(new URL(calls[0].url).pathname).toMatch(/^\/lol\/league\/v4\//);
    expect(new URL(calls[3].url).pathname).toMatch(/^\/lol\/match\/v5\//);
  });

  // API-07
  it('試合ID一覧はソロランク（queue=420）を指定し、渡した件数を count に入れる', async () => {
    const { calls } = stubFetch();
    const client = new RiotClient('jp1');

    const done = client.getMatchIds('puuid-1', 7);
    await vi.runAllTimersAsync();
    await done;

    const params = new URL(calls[0].url).searchParams;
    expect(params.get('queue')).toBe('420');
    expect(params.get('count')).toBe('7');
  });

  // API-07（startTime）
  it('試合ID一覧に startTime を渡すと URL に入れ、null なら入れない', async () => {
    const { calls } = stubFetch();
    const client = new RiotClient('jp1');

    const done = (async () => {
      await client.getMatchIds('puuid-1', 20, 1795944979);
      await client.getMatchIds('puuid-1', 20, null);
      await client.getMatchIds('puuid-1');
    })();
    await vi.runAllTimersAsync();
    await done;

    const params = calls.map(c => new URL(c.url).searchParams);
    expect(params[0].get('startTime')).toBe('1795944979');
    expect(params[0].get('queue')).toBe('420');
    expect(params[0].get('count')).toBe('20');
    expect(params[1].has('startTime')).toBe(false);
    expect(params[2].has('startTime')).toBe(false);
  });

  // API-10
  it('応答ヘッダーのキー全体の上限を読み、次のリクエストから間隔を合わせる', async () => {
    // 500回/10秒 → 20ミリ秒おき
    const { calls } = stubFetch([{ status: 200, headers: { 'x-app-rate-limit': '500:10,30000:600' } }]);
    const client = new RiotClient('jp1');

    const done = (async () => {
      for (const id of ['JP1_1', 'JP1_2', 'JP1_3']) await client.getMatch(id);
    })();
    await vi.runAllTimersAsync();
    await done;

    expect(gaps(calls)).toEqual([20, 20]);
  });

  // API-11
  it('API ごとの上限も読み、その API だけ間隔を合わせる', async () => {
    const headers = { 'x-app-rate-limit': '500:10', 'x-method-rate-limit': '50:10' };
    const { calls } = stubFetch([{ status: 200, headers }, { status: 200, headers }]);
    const client = new RiotClient('jp1');

    const done = (async () => {
      // 名簿の API は 50回/10秒 → 200ミリ秒おき
      await client.getLeagueEntries('RANKED_SOLO_5x5', 'PLATINUM', 'IV', 1);
      await client.getLeagueEntries('RANKED_SOLO_5x5', 'PLATINUM', 'IV', 2);
      await client.getLeagueEntries('RANKED_SOLO_5x5', 'PLATINUM', 'IV', 3);
      // 同じホストの別の API は、キー全体の上限（20ミリ秒おき）だけ
      await client.getApexLeague('RANKED_SOLO_5x5', 'master');
    })();
    await vi.runAllTimersAsync();
    await done;

    expect(gaps(calls)).toEqual([200, 200, 20]);
  });

  // API-12
  it('100回送った後の101回目は、1回目から 2分＋余裕 1秒が過ぎるまで送らない', async () => {
    const { calls } = stubFetch();
    const client = new RiotClient('jp1');

    const done = (async () => {
      for (let i = 0; i < 101; i++) await client.getMatch(`JP1_${i}`);
    })();
    await vi.runAllTimersAsync();
    await done;

    expect(calls).toHaveLength(101);
    expect(calls[99].at - calls[0].at).toBe(99 * 1200);
    expect(calls[100].at - calls[0].at).toBe(120_000 + 1000);
  });

  // API-13
  it('上限はホストごとに別に数える（jp1 に送った直後でも、asia には待たずに送る）', async () => {
    const { calls } = stubFetch();
    const client = new RiotClient('jp1');

    const done = (async () => {
      await client.getApexLeague('RANKED_SOLO_5x5', 'master'); // jp1
      await client.getMatch('JP1_1');                          // asia
      await client.getMatch('JP1_2');                          // asia
    })();
    await vi.runAllTimersAsync();
    await done;

    expect(calls.map(c => new URL(c.url).host)).toEqual(['jp1.api.riotgames.com', 'asia.api.riotgames.com', 'asia.api.riotgames.com']);
    expect(gaps(calls)).toEqual([0, 1200]);
  });

  // API-14
  it('同時に呼んでも、同じ時刻には送らず、間隔をあけて順に送る', async () => {
    const { calls } = stubFetch();
    const client = new RiotClient('jp1');

    const done = Promise.all(['JP1_1', 'JP1_2', 'JP1_3'].map(id => client.getMatch(id)));
    await vi.runAllTimersAsync();
    await done;

    expect(gaps(calls)).toEqual([1200, 1200]);
  });

  // API-15
  it.each([
    ['形が違う', 'abc'],
    ['回数が 0', '0:10'],
    ['秒数が 0', '100:0'],
    ['一部だけ形が違う（読める部分は前の上限と違う 100回/10秒）', '100:10,x'],
  ])('上限のヘッダーが読めない（%s）ときは、前に読んだ上限のまま使う', async (_label, broken) => {
    const { calls } = stubFetch([
      { status: 200, headers: { 'x-app-rate-limit': '500:10' } },
      { status: 200, headers: { 'x-app-rate-limit': broken } },
    ]);
    const client = new RiotClient('jp1');

    const done = (async () => {
      for (const id of ['JP1_1', 'JP1_2', 'JP1_3']) await client.getMatch(id);
    })();
    await vi.runAllTimersAsync();
    await done;

    expect(gaps(calls)).toEqual([20, 20]);
  });

  // API-16
  it('429 に Retry-After があれば、その秒数＋1秒を待って再試行する', async () => {
    const { calls } = stubFetch([{ status: 429, headers: { 'retry-after': '30' } }]);
    const client = new RiotClient('jp1');

    const done = client.getMatch('JP1_1');
    await vi.runAllTimersAsync();

    await expect(done).resolves.toEqual({});
    expect(gaps(calls)).toEqual([31_000]);
  });

  // API-17
  it('Retry-After が上限（130秒）を超えるときは、130秒＋1秒だけ待つ', async () => {
    const { calls } = stubFetch([{ status: 429, headers: { 'retry-after': '131' } }, { status: 429, headers: { 'retry-after': '130' } }]);
    const client = new RiotClient('jp1');

    const done = client.getMatch('JP1_1');
    await vi.runAllTimersAsync();

    await expect(done).resolves.toEqual({});
    expect(MAX_RETRY_AFTER_SECONDS).toBe(130);
    expect(gaps(calls)).toEqual([131_000, 131_000]);
  });

  // API-18
  it('Retry-After が読めない 429 は、指数バックオフで待つ（1秒・2秒）', async () => {
    const { calls } = stubFetch([{ status: 429, headers: { ...FAST, 'retry-after': 'soon' } }, { status: 429, headers: FAST }]);
    const client = new RiotClient('jp1');

    const done = client.getMatch('JP1_1');
    await vi.runAllTimersAsync();

    await expect(done).resolves.toEqual({});
    expect(gaps(calls)).toEqual([1000, 2000]);
  });

  // API-18（読み取り）
  it.each([
    ['30', 30],
    ['0', 0],
    [' 7 ', 7],
  ])('parseRetryAfter は %j を %i 秒と読む', (header, expected) => {
    expect(parseRetryAfter(header)).toBe(expected);
  });

  it.each([[null], ['soon'], ['1.5'], ['-1'], ['']])('parseRetryAfter は %j を null にする', header => {
    expect(parseRetryAfter(header)).toBeNull();
  });
});
