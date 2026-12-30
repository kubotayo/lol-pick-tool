import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// supabase クライアントは環境変数がないと初期化時にエラーになるため、モックに置き換える
// processed_matches の取得だけは、偽のテーブル（rows）から PostgREST と同じく1回最大1000行を返す
const db = vi.hoisted(() => ({
  rows:        [] as Array<{ match_id: string; patch: string }>,
  rangeCalls:  0,
  eqColumns:   [] as string[],
  rpcCalls:    [] as Array<{ fn: string; args: Record<string, unknown> }>,
  archiveResults: [] as number[],
  rpcErrors:   [] as Array<string | { message: string; code: string } | null>, // rpc の呼び出しごとのエラー（null なら成功。文字列は code のないエラー）
  // collection_logs の偽物: 読み取りが返す行・エラー、読み取りの条件、書き込みの内容・エラー
  logRows:        [] as Array<{ match_ids_start_time: unknown }>,
  logSelectError: null as string | null,
  logFilters:     [] as string[],
  logUpdates:     [] as Array<{ data: Record<string, unknown>; id: unknown }>,
  logUpdateError: null as string | null,
}));
vi.mock('./supabase', () => ({
  supabase: {
    // archive_old_patches は、db.archiveResults の値を順に返す
    rpc: async (fn: string, args: Record<string, unknown>) => {
      db.rpcCalls.push({ fn, args });
      const err = db.rpcErrors.shift();
      if (err) return { data: null, error: typeof err === 'string' ? { message: err } : err };
      return { data: fn === 'archive_old_patches' ? (db.archiveResults.shift() ?? 0) : null, error: null };
    },
    from: (table: string) => {
      if (table === 'collection_logs') {
        // 読み取り: select → eq → eq → not → order → limit。書き込み: update → eq
        const read = {
          eq:    (column: string, value: string) => { db.logFilters.push(`eq ${column} ${value}`); return read; },
          not:   (column: string, op: string, value: unknown) => { db.logFilters.push(`not ${column} ${op} ${String(value)}`); return read; },
          order: (column: string, opts: { ascending: boolean }) => { db.logFilters.push(`order ${column} ${opts.ascending ? 'asc' : 'desc'}`); return read; },
          limit: async (n: number) => {
            db.logFilters.push(`limit ${n}`);
            return db.logSelectError ? { data: null, error: { message: db.logSelectError } } : { data: db.logRows, error: null };
          },
        };
        return {
          select: (columns: string) => { db.logFilters.push(`select ${columns}`); return read; },
          update: (data: Record<string, unknown>) => ({
            eq: async (_column: string, id: unknown) => {
              db.logUpdates.push({ data, id });
              return { error: db.logUpdateError ? { message: db.logUpdateError } : null };
            },
          }),
        };
      }
      let patch: string | undefined;
      const query = {
        select: () => query,
        eq:     (column: string, value: string) => { db.eqColumns.push(column); patch = value; return query; },
        order:  () => query,
        range:  async (from: number, to: number) => {
          db.rangeCalls++;
          const matched = db.rows.filter(r => r.patch === patch);
          return { data: matched.slice(from, Math.min(to + 1, from + 1000)).map(r => ({ match_id: r.match_id })), error: null };
        },
      };
      return query;
    },
  },
}));

import {
  buildChampionRows, buildCounterRows, buildItemRows, getProcessedMatchIds, archiveOldPatches, createChunkWriter, applyBatchResult,
  getSavedMatchIdsStartTime, saveMatchIdsStartTime,
} from './supabaseWriter';
import { createAggregationResult, aggregateMatch } from './aggregator';
import type { MatchDto } from './types';

// 2人だけの最小構成の試合（MID 同士の対面）
function makeMatch(gameVersion = '16.21.829.8620'): MatchDto {
  const base = { item0: 0, item1: 0, item2: 0, item3: 0, item4: 0, item5: 0, item6: 3340 };
  return {
    info: {
      gameVersion,
      participants: [
        { ...base, puuid: 'a', championId: 1,  teamPosition: 'MIDDLE', teamId: 100, win: true,  item0: 3031, item1: 3153 },
        { ...base, puuid: 'b', championId: 99, teamPosition: 'MIDDLE', teamId: 200, win: false },
      ],
    },
  } as unknown as MatchDto;
}

describe('build*Rows', () => {
  const agg = createAggregationResult();
  aggregateMatch(makeMatch(), '16.21', 'JP', ['all'], agg);
  aggregateMatch(makeMatch(), '16.21', 'JP', ['all'], agg);

  it('champion_stats の行にキーと集計値を展開する', () => {
    expect(buildChampionRows(agg.championStats)).toEqual(expect.arrayContaining([
      { champion_id: 1,  lane: 'MID', rank_tier: 'all', games_played: 2, wins: 2 },
      { champion_id: 99, lane: 'MID', rank_tier: 'all', games_played: 2, wins: 0 },
    ]));
  });

  it('counter_stats の行に相手チャンピオンIDを展開する', () => {
    expect(buildCounterRows(agg.counterStats)).toEqual(expect.arrayContaining([
      { champion_id: 1, enemy_champion_id: 99, lane: 'MID', rank_tier: 'all', games_played: 2, wins: 2 },
    ]));
  });

  it('item_build_stats の行にアイテムIDを展開する（空スロットのみの人は含まない）', () => {
    expect(buildItemRows(agg.itemBuildStats)).toEqual([
      { champion_id: 1, lane: 'MID', item_ids: '3031,3153', rank_tier: 'all', games_played: 2, wins: 2 },
    ]);
  });
});

describe('aggregateMatch（複数のランク帯への加算）', () => {
  it('指定したランク帯それぞれに同じ試合を1回ずつ加算する', () => {
    const agg = createAggregationResult();
    aggregateMatch(makeMatch(), '16.21', 'JP', ['all', 'platinum_plus', 'diamond_plus'], agg);

    const rows = buildChampionRows(agg.championStats).filter(r => r.champion_id === 1);
    expect(rows.map(r => r.rank_tier).sort()).toEqual(['all', 'diamond_plus', 'platinum_plus']);
    expect(rows.every(r => r.games_played === 1 && r.wins === 1)).toBe(true);
    // 負けた側も、3つのランク帯に 1試合・0勝で入る
    const loserRows = buildChampionRows(agg.championStats).filter(r => r.champion_id === 99);
    expect(loserRows.map(r => r.rank_tier).sort()).toEqual(['all', 'diamond_plus', 'platinum_plus']);
    expect(loserRows.every(r => r.games_played === 1 && r.wins === 0)).toBe(true);
    // counter_stats は 2人 × 3ランク帯。どのランク帯にも、勝った側（1 対 99）と負けた側（99 対 1）の行が同じ値で入る
    const tiers = ['all', 'diamond_plus', 'platinum_plus'];
    const byTier = <T extends { rank_tier: string; champion_id: number }>(a: T, b: T) =>
      a.rank_tier.localeCompare(b.rank_tier) || a.champion_id - b.champion_id;
    expect(buildCounterRows(agg.counterStats).sort(byTier)).toEqual(tiers.flatMap(rank_tier => [
      { champion_id: 1,  enemy_champion_id: 99, lane: 'MID', rank_tier, games_played: 1, wins: 1 },
      { champion_id: 99, enemy_champion_id: 1,  lane: 'MID', rank_tier, games_played: 1, wins: 0 },
    ]));
    // item_build_stats は、アイテムがある1人 × 3ランク帯
    expect(buildItemRows(agg.itemBuildStats).sort(byTier)).toEqual(tiers.map(rank_tier => (
      { champion_id: 1, lane: 'MID', item_ids: '3031,3153', rank_tier, games_played: 1, wins: 1 }
    )));
  });

  it('対象パッチ以外の試合は加算しない', () => {
    const agg = createAggregationResult();
    aggregateMatch(makeMatch('16.20.1.1'), '16.21', 'JP', ['all'], agg);
    expect(agg.championStats.size).toBe(0);
  });
});

// DB-08
describe('getProcessedMatchIds', () => {
  it.each([
    [999, 1], [1000, 2], [1001, 2], [2000, 3],
  ])('対象パッチの行が %i 件なら全件をページ単位で取り、別パッチの行は含まない', async (count, pages) => {
    db.rows = [
      ...Array.from({ length: count }, (_, i) => ({ match_id: `JP1_${i}`, patch: '16.21' })),
      ...Array.from({ length: 5 },     (_, i) => ({ match_id: `JP1_old${i}`, patch: '16.20' })),
    ];
    db.rangeCalls = 0;
    db.eqColumns = [];

    const ids = await getProcessedMatchIds('16.21');

    expect(ids.size).toBe(count);
    expect([...ids].some(id => id.startsWith('JP1_old'))).toBe(false);
    expect(db.rangeCalls).toBe(pages);
    expect(db.eqColumns.every(c => c === 'patch')).toBe(true);
  });
});

// DB-13（バッチ側）
describe('archiveOldPatches', () => {
  it('0 が返るまで繰り返し呼び、消した行の合計を返す', async () => {
    db.rpcCalls = [];
    db.rpcErrors = [];
    db.archiveResults = [20000, 20000, 5, 0];

    const total = await archiveOldPatches('16.22');

    expect(total).toBe(40005);
    expect(db.rpcCalls).toHaveLength(4);
    expect(db.rpcCalls.every(c => c.fn === 'archive_old_patches' && c.args.p_current_patch === '16.22' && c.args.p_limit === 20000)).toBe(true);
  });

  // DB-15
  it('rpc がエラーを返したら「古いパッチの削除に失敗」のエラーにする', async () => {
    db.rpcCalls = [];
    db.rpcErrors = ['canceling statement due to statement timeout'];
    await expect(archiveOldPatches('16.22')).rejects.toThrow('[archive_old_patches] 古いパッチの削除に失敗: canceling statement due to statement timeout');
  });
});

// LOG-07
describe('createChunkWriter', () => {
  it('書き込みに成功した試合だけを数え、失敗した後もそれまでの数を返す', async () => {
    db.rpcCalls = [];
    db.rpcErrors = [null, null, 'connection refused'];
    const writer = createChunkWriter('16.22', 'JP');
    const agg = createAggregationResult();

    await writer.write(agg, ['m1', 'm2', 'm3']);
    await writer.write(agg, ['m4', 'm5']);
    await expect(writer.write(agg, ['m6'])).rejects.toThrow('[apply_batch_result] 書き込み失敗: connection refused');

    expect(writer.written()).toBe(5);
    expect(db.rpcCalls.map(c => c.fn)).toEqual(['apply_batch_result', 'apply_batch_result', 'apply_batch_result']);
    expect(db.rpcCalls.map(c => (c.args.p_match_ids as string[]).length)).toEqual([3, 2, 1]);
  });
});

// AGG-11
describe('applyBatchResult', () => {
  it('item_build_stats には書き込まない（集計はしても、DB に送るアイテムビルドの行は空）', async () => {
    db.rpcCalls = [];
    db.rpcErrors = [];
    const agg = createAggregationResult();
    aggregateMatch(makeMatch(), '16.21', 'JP', ['all'], agg);
    expect(buildItemRows(agg.itemBuildStats).length).toBeGreaterThan(0); // 集計にはアイテムビルドがある

    const counts = await applyBatchResult(agg, ['m1'], '16.21', 'JP');

    const args = db.rpcCalls[0].args;
    expect(args.p_item_rows).toEqual([]);
    expect((args.p_champion_rows as unknown[]).length).toBeGreaterThan(0);
    expect((args.p_counter_rows as unknown[]).length).toBeGreaterThan(0);
    expect(counts.itemRows).toBe(0);
  });
});

describe('applyBatchResult のやり直し（時間の上限で取り消されたとき）', () => {
  const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' };
  const run = () => {
    const agg = createAggregationResult();
    aggregateMatch(makeMatch(), '16.21', 'JP', ['all'], agg);
    const writer = createChunkWriter('16.21', 'JP');
    // 待ちの途中（まだ終わっていないこと）を見るため、await せずに結果だけ受け取る
    let settled: 'ok' | Error | null = null;
    const promise = writer.write(agg, ['m1', 'm2']).then(() => { settled = 'ok'; }, (e: Error) => { settled = e; });
    return { writer, promise, settled: () => settled };
  };
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    db.rpcCalls = [];
    db.rpcErrors = [];
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // LOG-16
  it('1回目が時間の上限で取り消されたら、10秒待って同じ内容でやり直し、成功した試合を1回だけ数える', async () => {
    db.rpcErrors = [TIMEOUT, null];
    const { writer, promise, settled } = run();

    await vi.advanceTimersByTimeAsync(9_999);
    expect(db.rpcCalls).toHaveLength(1);
    expect(settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await promise;

    expect(settled()).toBe('ok');
    expect(db.rpcCalls).toHaveLength(2);
    expect(db.rpcCalls[1]).toEqual(db.rpcCalls[0]);
    expect(db.rpcCalls[0].args.p_match_ids).toEqual(['m1', 'm2']);
    expect(writer.written()).toBe(2);
    expect(warn.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      '[apply_batch_result] 書き込みが時間の上限で取り消されたため、10秒後にやり直します（やり直し 1回目）: canceling statement due to statement timeout',
    ]);
  });

  // LOG-17
  it('3回続けて取り消されたら、10秒・30秒待ってやり直した後、書き込み失敗のエラーにする', async () => {
    db.rpcErrors = [TIMEOUT, TIMEOUT, TIMEOUT];
    const { writer, promise, settled } = run();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(db.rpcCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(db.rpcCalls).toHaveLength(2);
    expect(settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await promise;

    expect(db.rpcCalls).toHaveLength(3);
    const error = settled() as unknown;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('[apply_batch_result] 書き込み失敗: canceling statement due to statement timeout');
    expect(writer.written()).toBe(0);
    expect(warn.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      '[apply_batch_result] 書き込みが時間の上限で取り消されたため、10秒後にやり直します（やり直し 1回目）: canceling statement due to statement timeout',
      '[apply_batch_result] 書き込みが時間の上限で取り消されたため、30秒後にやり直します（やり直し 2回目）: canceling statement due to statement timeout',
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  // LOG-18
  it.each([
    ['ほかの SQLSTATE（主キーの重複 23505）', { message: 'duplicate key value violates unique constraint "processed_matches_pkey"', code: '23505' }],
    ['ロックの時間切れ（55P03）', { message: 'canceling statement due to lock timeout', code: '55P03' }],
    ['code のないエラー', 'connection refused'],
  ])('時間の上限ではないエラー（%s）は、やり直さずにすぐ書き込み失敗にする', async (_name, err) => {
    db.rpcErrors = [err, null];
    const { writer, promise, settled } = run();

    await vi.advanceTimersByTimeAsync(0);
    await promise;

    const message = typeof err === 'string' ? err : err.message;
    expect((settled() as unknown as Error).message).toBe(`[apply_batch_result] 書き込み失敗: ${message}`);
    expect(db.rpcCalls).toHaveLength(1);
    expect(writer.written()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('絞り込みの時刻の読み書き（collection_logs.match_ids_start_time）', () => {
  beforeEach(() => {
    db.logRows = [];
    db.logSelectError = null;
    db.logFilters = [];
    db.logUpdates = [];
    db.logUpdateError = null;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // LOG-08
  it('同じパッチ・リージョンの、値のある行のうち最も新しい時刻を、秒（切り捨て）で返す', async () => {
    db.logRows = [{ match_ids_start_time: '2023-11-14T22:21:40.999+00:00' }];

    await expect(getSavedMatchIdsStartTime('16.21', 'JP')).resolves.toBe(1_700_000_500);

    expect(db.logFilters).toEqual([
      'select match_ids_start_time',
      'eq patch 16.21',
      'eq region JP',
      'not match_ids_start_time is null',
      'order match_ids_start_time desc',
      'limit 1',
    ]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  // LOG-09
  it('値のある行がなければ null を返す（警告は出さない）', async () => {
    await expect(getSavedMatchIdsStartTime('16.21', 'JP')).resolves.toBeNull();
    expect(console.warn).not.toHaveBeenCalled();
  });

  // LOG-10
  it('読み取りが失敗したら（列がまだない場合など）、警告を1回出して null を返し、例外にしない', async () => {
    db.logSelectError = 'column collection_logs.match_ids_start_time does not exist';

    await expect(getSavedMatchIdsStartTime('16.21', 'JP')).resolves.toBeNull();

    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn).mock.calls[0][0]).toBe('[collection_logs] 絞り込みの時刻の取得に失敗（絞り込みなしで始める）:');
    expect(String(vi.mocked(console.warn).mock.calls[0][1])).toContain('match_ids_start_time does not exist');
  });

  // LOG-11
  it.each([
    ['時刻として読めない文字', 'not a time'],
    ['文字でない値', 1_700_000_500],
    ['今より後（2100年）', '2100-01-01T00:00:00+00:00'],
    ['1970年より前', '1969-12-31T23:59:59+00:00'],
  ])('値が使えない（%s）ときは、警告を1回出して null を返す', async (_label, value) => {
    db.logRows = [{ match_ids_start_time: value }];

    await expect(getSavedMatchIdsStartTime('16.21', 'JP')).resolves.toBeNull();

    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn).mock.calls[0][0]).toBe(`[collection_logs] 絞り込みの時刻が使えない値のため、使わない: ${String(value)}`);
  });

  // LOG-12
  it('覚えた時刻を、今回の行に UTC の時刻で書き込む', async () => {
    await saveMatchIdsStartTime(42, 1_700_000_500);

    expect(db.logUpdates).toEqual([{ data: { match_ids_start_time: '2023-11-14T22:21:40.000Z' }, id: 42 }]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  // LOG-13
  it.each([
    ['開始ログの行がない', null, 1_700_000_500],
    ['覚えた時刻がない', 42, null],
  ])('%s ときは、書き込まない', async (_label, logId, startTime) => {
    await saveMatchIdsStartTime(logId, startTime);

    expect(db.logUpdates).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  // LOG-14
  it('書き込みが失敗しても（列がまだない場合など）、警告を1回出すだけで、例外にしない', async () => {
    db.logUpdateError = 'column "match_ids_start_time" of relation "collection_logs" does not exist';

    await expect(saveMatchIdsStartTime(42, 1_700_000_500)).resolves.toBeUndefined();

    expect(db.logUpdates).toHaveLength(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn).mock.calls[0][0]).toBe('[collection_logs] 絞り込みの時刻の記録に失敗（処理は継続）:');
  });
});

