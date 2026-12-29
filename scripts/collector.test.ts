import { describe, it, expect, vi } from 'vitest';
import { collectMatches, formatMatchIdsStartTime, formatRequestStats, hasSingleWinningTeam, type MatchSource, type CollectOptions, type RequestStats } from './collector';
import { buildChampionRows } from './supabaseWriter';
import type { Roster } from './roster';
import type { CollectTier } from './rank';
import type { MatchDto } from './types';

// supabaseWriter が読み込む supabase クライアントは環境変数がないと初期化時にエラーになるため、モックに置き換える
vi.mock('./supabase', () => ({ supabase: {} }));

const PATCH = '16.21';
const POSITIONS = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'];

// 10人の試合を作る（先頭5人が勝ちチーム）。championId は人ごとに変える
// gameCreation は試合が作られた時刻（エポックミリ秒）。platformId は試合が行われたサーバー
function makeMatch(puuids: string[], gameVersion = '16.21.1.1', gameCreation: unknown = 1_700_000_000_000, platformId: unknown = 'JP1'): MatchDto {
  return {
    info: {
      gameVersion,
      gameCreation,
      platformId,
      participants: puuids.map((puuid, i) => ({
        puuid,
        championId:   i + 1,
        championName: `C${i + 1}`,
        teamPosition: POSITIONS[i % 5],
        teamId:       i < 5 ? 100 : 200,
        win:          i < 5,
        item0: 0, item1: 0, item2: 0, item3: 0, item4: 0, item5: 0, item6: 0,
      })),
    },
  } as unknown as MatchDto;
}

// プレイヤーごとの試合ID一覧と、試合IDごとの試合を持つ偽の Riot API
function makeSource(matchIdsByPlayer: Record<string, string[]>, matches: Record<string, MatchDto>) {
  const source = {
    // 引数の型を MatchSource に合わせる（呼び出しの引数〔count・startTime〕を確かめるテストで使う）
    getMatchIds: vi.fn<MatchSource['getMatchIds']>(async puuid => matchIdsByPlayer[puuid] ?? []),
    getMatch:    vi.fn(async (id: string) => {
      const m = matches[id];
      if (!m) throw new Error(`404 ${id}`);
      return m;
    }),
  } satisfies MatchSource;
  return source;
}

// 名簿: 指定した人をそのランク・ポイントで登録する
function makeRoster(entries: Array<[string, CollectTier, number]>): Roster {
  return new Map(entries.map(([puuid, tier, points]) => [puuid, { tier, points }]));
}

function options(overrides: Partial<CollectOptions>): CollectOptions {
  return {
    patch:            PATCH,
    region:           'JP',
    platformId:       'JP1',
    targetTiers:      ['PLATINUM'],
    roster:           new Map(),
    seedPools:        { PLATINUM: [], EMERALD: [], DIAMOND: [], MASTER: [] },
    processedIds:     new Set(),
    seedsPerTier:     5,
    matchesPerPlayer: 20,
    shouldStop:       () => null,
    ...overrides,
  };
}

// 名簿にいない9人（Gold 相当）で埋めた10人
const others = (prefix: string) => Array.from({ length: 9 }, (_, i) => `${prefix}-x${i}`);

// 打ち切りの回数だけを取り出す（数える先を、3つまとめて比べるため）
const patchStops = (stats: RequestStats) => ({
  older: stats.olderPatchStops, newer: stats.newerPatchStops, unknown: stats.unknownPatchStops,
});

describe('collectMatches', () => {
  // 名簿に p1〜p3（Platinum）を入れ、p1 → p2 → p3 の順に試合ID一覧を取りに行く
  const threePlayers = () => ({
    roster:    makeRoster([['p1', 'PLATINUM', 1700], ['p2', 'PLATINUM', 1700], ['p3', 'PLATINUM', 1700]]),
    seedPools: { PLATINUM: ['p3', 'p2', 'p1'], EMERALD: [], DIAMOND: [], MASTER: [] },
  });
  // getMatchIds に渡した（プレイヤー・startTime）の一覧
  const startTimes = (source: ReturnType<typeof makeSource>) => source.getMatchIds.mock.calls.map(c => [c[0], c[2]]);

  // LOOP-20
  it('古いパッチの試合を見たら、次のプレイヤーからは、その試合が作られた時刻（秒。切り捨て）より後の試合だけを取りに行く', async () => {
    const source = makeSource(
      { p1: ['old1'], p2: ['m2'], p3: [] },
      {
        old1: makeMatch(['p1', ...others('old1')], '16.20.1.1', 1_700_000_500_999),
        m2:   makeMatch(['p2', ...others('m2')]),
      },
    );

    const result = await collectMatches(source, options(threePlayers()));

    expect(startTimes(source)).toEqual([['p1', null], ['p2', 1_700_000_500], ['p3', 1_700_000_500]]);
    expect(result.matchIdsStartTime).toBe(1_700_000_500);
    expect(result.matchIds).toEqual(['m2']);
  });

  // LOOP-21
  it('絞り込みの時刻は、後から見た古いパッチの試合のほうが新しいときだけ進める（戻さない）', async () => {
    const source = makeSource(
      { p1: ['oldNew'], p2: ['oldOld'], p3: [] },
      {
        oldNew: makeMatch(['p1', ...others('oldNew')], '16.20.1.1', 2_000_000_000),
        oldOld: makeMatch(['p2', ...others('oldOld')], '16.19.1.1', 1_000_000_000),
      },
    );

    const result = await collectMatches(source, options(threePlayers()));

    expect(startTimes(source)).toEqual([['p1', null], ['p2', 2_000_000], ['p3', 2_000_000]]);
    expect(result.matchIdsStartTime).toBe(2_000_000);

    // 逆の順（古いほうを先に見る）なら、後から進む
    const reversed = makeSource(
      { p1: ['oldOld'], p2: ['oldNew'], p3: [] },
      {
        oldNew: makeMatch(['p2', ...others('oldNew')], '16.20.1.1', 2_000_000_000),
        oldOld: makeMatch(['p1', ...others('oldOld')], '16.19.1.1', 1_000_000_000),
      },
    );
    await collectMatches(reversed, options(threePlayers()));
    expect(startTimes(reversed)).toEqual([['p1', null], ['p2', 1_000_000], ['p3', 2_000_000]]);
  });

  // LOOP-22
  // 最後の列は、打ち切りを数える先（古い・新しい・パッチ不明）。パッチの新旧だけで決まり、作られた時刻やサーバーは関係しない
  it.each<[string, string, unknown, unknown, 'older' | 'newer' | 'unknown']>([
    ['対象より新しいパッチ', '16.22.1.1', 1_700_000_500_000, 'JP1', 'newer'],
    ['メジャーが新しいパッチ（マイナーだけを比べると古く見える）', '17.1.1.1', 1_700_000_500_000, 'JP1', 'newer'],
    ['比べられないパッチ', 'x.y.1.1', 1_700_000_500_000, 'JP1', 'unknown'],
    ['文字は違うが数字としては対象と同じパッチ（16.021）', '16.021.1.1', 1_700_000_500_000, 'JP1', 'unknown'],
    ['作られた時刻が 0', '16.20.1.1', 0, 'JP1', 'older'],
    ['作られた時刻が null', '16.20.1.1', null, 'JP1', 'older'],
    ['作られた時刻が数字でない', '16.20.1.1', 'abc', 'JP1', 'older'],
    ['作られた時刻が今より後（2100年）', '16.20.1.1', 4_102_444_800_000, 'JP1', 'older'],
    ['ほかのサーバー（KR）', '16.20.1.1', 1_700_000_500_000, 'KR', 'older'],
    ['サーバーが分からない', '16.20.1.1', 1_700_000_500_000, null, 'older'],
  ])('%s の試合では、絞り込みを進めない（打ち切りはする）', async (_label, gameVersion, gameCreation, platformId, stopKind) => {
    const source = makeSource(
      { p1: ['other', 'rest'], p2: [] },
      {
        other: makeMatch(['p1', ...others('other')], gameVersion, gameCreation, platformId),
        rest:  makeMatch(['p1', ...others('rest')]),
      },
    );
    const { roster, seedPools } = threePlayers();

    const result = await collectMatches(source, options({ roster, seedPools }));

    expect(startTimes(source)).toEqual([['p1', null], ['p2', null], ['p3', null]]);
    expect(result.matchIdsStartTime).toBeNull();
    expect(patchStops(result.requestStats)).toEqual({ older: 0, newer: 0, unknown: 0, [stopKind]: 1 });
    expect(source.getMatch).toHaveBeenCalledTimes(1); // 残りの rest は取りに行かない
  });

  // LOOP-28
  it('前回までの実行で覚えた時刻を渡すと、最初のプレイヤーからその時刻で絞り、より新しい古いパッチの試合を見たときだけ進める', async () => {
    const source = makeSource(
      { p1: ['older'], p2: ['newer'], p3: [] },
      {
        // 覚えた時刻（1,700,000,500）より前に作られた古いパッチの試合。進めない
        older: makeMatch(['p1', ...others('older')], '16.20.1.1', 1_700_000_400_000),
        // 覚えた時刻より後に作られた古いパッチの試合。進める
        newer: makeMatch(['p2', ...others('newer')], '16.20.1.1', 1_700_000_600_000),
      },
    );

    const result = await collectMatches(source, options({ ...threePlayers(), initialMatchIdsStartTime: 1_700_000_500 }));

    expect(startTimes(source)).toEqual([['p1', 1_700_000_500], ['p2', 1_700_000_500], ['p3', 1_700_000_600]]);
    expect(result.matchIdsStartTime).toBe(1_700_000_600);
  });

  // LOOP-29
  it('前回までの実行で覚えた時刻は、古いパッチの試合を1つも見なくても、結果にそのまま残す', async () => {
    const source = makeSource({ p1: ['m1'], p2: [], p3: [] }, { m1: makeMatch(['p1', ...others('m1')]) });

    const result = await collectMatches(source, options({ ...threePlayers(), initialMatchIdsStartTime: 1_700_000_500 }));

    expect(startTimes(source)).toEqual([['p1', 1_700_000_500], ['p2', 1_700_000_500], ['p3', 1_700_000_500]]);
    expect(result.matchIdsStartTime).toBe(1_700_000_500);
    expect(result.matchIds).toEqual(['m1']);
  });

  // LOOP-23
  it('メジャーが古いパッチ（マイナーだけを比べると新しく見える 15.24）の試合でも、絞り込みを進める', async () => {
    const source = makeSource(
      { p1: ['old'], p2: [] },
      { old: makeMatch(['p1', ...others('old')], '15.24.1.1', 1_700_000_500_000) },
    );

    const result = await collectMatches(source, options({ ...threePlayers(), patch: '16.1' }));

    expect(startTimes(source)).toEqual([['p1', null], ['p2', 1_700_000_500], ['p3', 1_700_000_500]]);
    expect(result.matchIdsStartTime).toBe(1_700_000_500);
  });

  it('複数のプレイヤーから同じ試合IDが返っても1回だけ集計する', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700], ['p2', 'PLATINUM', 1700]]);
    const source = makeSource(
      { p1: ['m1'], p2: ['m1'] },
      { m1: makeMatch(['p1', 'p2', ...others('m1').slice(0, 8)]) },
    );

    const result = await collectMatches(source, options({ roster, seedPools: { PLATINUM: ['p2', 'p1'], EMERALD: [], DIAMOND: [], MASTER: [] } }));

    expect(result.matchIds).toEqual(['m1']);
    expect(source.getMatch).toHaveBeenCalledTimes(1);
    expect(result.stopReason).toBe('queue_empty');
  });

  it('前回までに処理済みの試合は取りに行かない', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700]]);
    const source = makeSource({ p1: ['done', 'm2'] }, { m2: makeMatch(['p1', ...others('m2')]) });

    const result = await collectMatches(source, options({
      roster, processedIds: new Set(['done']),
      seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: [], MASTER: [] },
    }));

    expect(result.matchIds).toEqual(['m2']);
    expect(source.getMatch).not.toHaveBeenCalledWith('done');
  });

  it('古いパッチの試合が出たら、そのプレイヤーの残りの試合は取りに行かない', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700]]);
    const source = makeSource(
      { p1: ['new1', 'old1', 'old2', 'old3'] },
      {
        new1: makeMatch(['p1', ...others('n1')]),
        old1: makeMatch(['p1', ...others('o1')], '16.20.1.1'),
        old2: makeMatch(['p1', ...others('o2')], '16.20.1.1'),
        old3: makeMatch(['p1', ...others('o3')], '16.20.1.1'),
      },
    );

    const result = await collectMatches(source, options({ roster, seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: [], MASTER: [] } }));

    expect(result.matchIds).toEqual(['new1']);
    expect(source.getMatch.mock.calls.map(c => c[0])).toEqual(['new1', 'old1']);
  });

  it('リメイクの試合は集計せず、参加者も次のシードにしないが、同じプレイヤーの残りの試合は続ける', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700], ['p2', 'PLATINUM', 1700]]);
    const remake = makeMatch(['p1', 'p2', ...others('r1').slice(0, 8)]);
    remake.info.participants.forEach(p => { p.gameEndedInEarlySurrender = true; });
    const source = makeSource(
      { p1: ['r1', 'm2'] },
      { r1: remake, m2: makeMatch(['p1', ...others('m2')]) },
    );

    const result = await collectMatches(source, options({ roster, seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: [], MASTER: [] } }));

    expect(result.matchIds).toEqual(['m2']);
    expect(result.collected.PLATINUM).toBe(1);
    expect(source.getMatchIds).not.toHaveBeenCalledWith('p2', expect.anything());
  });

  it('複数のランクを対象にしたとき、ランクごとの試合数をそろえる', async () => {
    // 各ランクに十分な数のプレイヤーと試合を用意する
    const roster: Array<[string, CollectTier, number]> = [];
    const idsByPlayer: Record<string, string[]> = {};
    const matches: Record<string, MatchDto> = {};
    for (const [tier, points] of [['PLATINUM', 1700], ['DIAMOND', 2500]] as const) {
      for (let i = 0; i < 10; i++) {
        const puuid = `${tier}-${i}`;
        roster.push([puuid, tier, points]);
        idsByPlayer[puuid] = [0, 1, 2].map(j => `${puuid}-m${j}`);
        for (const id of idsByPlayer[puuid]) matches[id] = makeMatch([puuid, ...others(id)]);
      }
    }
    const seedPools = {
      PLATINUM: roster.filter(r => r[1] === 'PLATINUM').map(r => r[0]),
      EMERALD: [], MASTER: [],
      DIAMOND: roster.filter(r => r[1] === 'DIAMOND').map(r => r[0]),
    };

    const result = await collectMatches(makeSource(idsByPlayer, matches), options({
      roster: makeRoster(roster), seedPools, targetTiers: ['PLATINUM', 'DIAMOND'],
      shouldStop: total => (total >= 20 ? 'match_limit' : null),
    }));

    expect(result.stopReason).toBe('match_limit');
    expect(result.matchIds).toHaveLength(20);
    expect(Math.abs(result.collected.PLATINUM - result.collected.DIAMOND)).toBeLessThanOrEqual(1);
  });

  it('試合の参加者のうち、名簿にいて収集対象ランクの人だけを次のシードにする', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700], ['p2', 'PLATINUM', 1700], ['d1', 'DIAMOND', 2500]]);
    const source = makeSource(
      { p1: ['m1'], p2: ['m2'], d1: ['m3'] },
      {
        m1: makeMatch(['p1', 'p2', 'd1', ...others('m1').slice(0, 7)]),
        m2: makeMatch(['p2', ...others('m2')]),
        m3: makeMatch(['d1', ...others('m3')]),
      },
    );

    const result = await collectMatches(source, options({ roster, seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: ['d1'], MASTER: [] } }));

    // p2 はスノーボールで追加される。d1 は DIAMOND が対象外なので追加されない。名簿にいない人も追加されない
    expect(source.getMatchIds.mock.calls.map(c => c[0])).toEqual(['p1', 'p2']);
    expect(result.matchIds).toEqual(['m1', 'm2']);
  });

  it('10人の平均ランクで、加算するランク帯を決める', async () => {
    const masters = Array.from({ length: 10 }, (_, i) => `ms${i}`);
    const roster = makeRoster(masters.map(p => [p, 'MASTER', 2900] as [string, CollectTier, number]));
    const source = makeSource({ ms0: ['m1'] }, { m1: makeMatch(masters) });

    const result = await collectMatches(source, options({
      roster, targetTiers: ['MASTER'],
      seedPools: { PLATINUM: [], EMERALD: [], DIAMOND: [], MASTER: ['ms0'] },
      shouldStop: total => (total >= 1 ? 'match_limit' : null),
    }));

    expect(result.rankTierCounts).toEqual({ all: 1, platinum_plus: 1, diamond_plus: 1, master_plus: 1 });
    const tiers = new Set(buildChampionRows(result.aggregation.championStats).map(r => r.rank_tier));
    expect([...tiers].sort()).toEqual(['all', 'diamond_plus', 'master_plus', 'platinum_plus']);
  });

  it('試合詳細の取得に失敗しても、次の試合に進む', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700]]);
    const source = makeSource({ p1: ['missing', 'm2'] }, { m2: makeMatch(['p1', ...others('m2')]) });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await collectMatches(source, options({ roster, seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: [], MASTER: [] } }));
    const warnings = warn.mock.calls;
    warn.mockRestore();

    // 失敗した試合は集計・処理済みに入れず、次の試合は取りに行く
    expect(source.getMatch.mock.calls.map(c => c[0])).toEqual(['missing', 'm2']);
    expect(result.matchIds).toEqual(['m2']);
    expect(result.requestStats.matchFailures).toBe(1);
    // 警告は console.warn（標準エラー出力）に、失敗した試合ID を付けて1回だけ出す
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toBe('[collect] 試合詳細取得失敗 missing:');
    expect(warnings[0][1]).toBeInstanceOf(Error);
  });

  // LOOP-05
  it('対象パッチより新しいパッチの試合も集計しない', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700]]);
    const source = makeSource({ p1: ['newer'] }, { newer: makeMatch(['p1', ...others('nw')], '16.22.1.1') });

    const result = await collectMatches(source, options({ roster, seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: [], MASTER: [] } }));

    expect(result.matchIds).toEqual([]);
    expect(result.aggregation.championStats.size).toBe(0);
  });

  // LOOP-08
  it('キューが空のランクには名簿から5人ずつ補充し、残りが5人未満なら残り全員を入れる', async () => {
    // シードは末尾から使うので、s7〜s3 の5人が先に入り、s2・s1 は次の補充で入る
    const seeds = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];
    const roster = makeRoster([...seeds, 'snow', 'snow2'].map(p => [p, 'PLATINUM', 1700] as [string, CollectTier, number]));
    // s7 の試合に snow、s2 の試合に snow2 が出ている。スノーボールで追加された人は、その時点のキューの後ろに並ぶ
    const source = makeSource(
      { s7: ['m1'], s2: ['m2'] },
      {
        m1: makeMatch(['s7', 'snow', ...others('m1').slice(0, 8)]),
        m2: makeMatch(['s2', 'snow2', ...others('m2').slice(0, 8)]),
      },
    );

    await collectMatches(source, options({ roster, seedPools: { PLATINUM: seeds, EMERALD: [], DIAMOND: [], MASTER: [] } }));

    // 最初の補充が1人ずつなら snow が s6 より前に、7人まとめてなら s1 より後ろに来る
    // 2回目の補充が1人ずつなら snow2 が s1 より前に来る
    expect(source.getMatchIds.mock.calls.map(c => c[0])).toEqual(['s7', 's6', 's5', 's4', 's3', 'snow', 's2', 's1', 'snow2']);
  });

  // API-07（バッチの 20件は collect.ts の MATCHES_PER_PLAYER から matchesPerPlayer で渡る）
  it('1人から取る試合数（matchesPerPlayer）を、試合ID一覧の取得に渡す', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700]]);
    const source = makeSource({}, {});

    await collectMatches(source, options({ roster, matchesPerPlayer: 20, seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: [], MASTER: [] } }));

    expect(source.getMatchIds).toHaveBeenCalledWith('p1', 20, null);
  });

  // LOOP-10
  it('一度キューに入れたプレイヤーが別の試合にも出ていたら、二度目はキューに入れない', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700], ['p2', 'PLATINUM', 1700]]);
    const source = makeSource(
      { p1: ['m1', 'm2'] },
      {
        m1: makeMatch(['p1', 'p2', ...others('m1').slice(0, 8)]),
        m2: makeMatch(['p1', 'p2', ...others('m2').slice(0, 8)]),
      },
    );

    await collectMatches(source, options({ roster, seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: [], MASTER: [] } }));

    expect(source.getMatchIds.mock.calls.map(c => c[0])).toEqual(['p1', 'p2']);
  });

  // LOOP-11（02 エラー時の動き。旧 06 Q-4）
  it('試合ID一覧の取得に失敗したプレイヤーは飛ばして、次のプレイヤーに進む', async () => {
    // 失敗するプレイヤーの PUUID は 8文字より長くして、警告に先頭の8文字だけが出ることを確かめる
    const failing = 'abcdefgh-rest-of-puuid';
    const roster = makeRoster([[failing, 'PLATINUM', 1700], ['p2', 'PLATINUM', 1700]]);
    const source = makeSource({ p2: ['m2'] }, { m2: makeMatch(['p2', ...others('m2')]) });
    source.getMatchIds.mockRejectedValueOnce(new Error('500'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 末尾から使うので failing が先
    const result = await collectMatches(source, options({ roster, seedPools: { PLATINUM: ['p2', failing], EMERALD: [], DIAMOND: [], MASTER: [] } }));
    const warnings = warn.mock.calls;
    warn.mockRestore();

    expect(source.getMatchIds.mock.calls.map(c => c[0])).toEqual([failing, 'p2']);
    expect(result.matchIds).toEqual(['m2']);
    expect(result.requestStats.matchIdFailures).toBe(1);
    // 警告は console.warn（標準エラー出力）に、PUUID の先頭8文字だけを付けて1回だけ出す
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toBe('[collect] 試合ID取得失敗 PUUID=abcdefgh...:');
    expect(warnings[0][1]).toBeInstanceOf(Error);
  });

  // LOOP-18
  it('勝者が1チームでない試合（両チームとも負けなど）は集計せず、参加者も次のシードにしないが、同じプレイヤーの残りの試合は続ける', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700], ['p2', 'PLATINUM', 1700]]);
    const aborted = makeMatch(['p1', 'p2', ...others('a1').slice(0, 8)]);
    aborted.info.participants.forEach(p => { p.win = false; }); // 不正対策による中止（Abort_AntiCheatExit）で両チームとも負け
    const source = makeSource(
      { p1: ['a1', 'm2'] },
      { a1: aborted, m2: makeMatch(['p1', ...others('m2')]) },
    );

    const result = await collectMatches(source, options({ roster, seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: [], MASTER: [] } }));

    expect(result.matchIds).toEqual(['m2']);
    expect(result.collected.PLATINUM).toBe(1);
    expect(source.getMatchIds).not.toHaveBeenCalledWith('p2', expect.anything());
  });

  it('hasSingleWinningTeam: 勝った参加者がちょうど5人で同じチームのときだけ true', () => {
    const match = makeMatch(Array.from({ length: 10 }, (_, i) => `u${i}`));
    const ps = match.info.participants;
    expect(hasSingleWinningTeam(ps)).toBe(true);
    expect(hasSingleWinningTeam(ps.map(p => ({ ...p, win: false })))).toBe(false);               // 両チームとも負け
    expect(hasSingleWinningTeam(ps.map(p => ({ ...p, win: true })))).toBe(false);                // 両チームとも勝ち
    expect(hasSingleWinningTeam(ps.map((p, i) => ({ ...p, win: i < 4 })))).toBe(false);           // 勝者が4人
    expect(hasSingleWinningTeam(ps.map((p, i) => ({ ...p, win: i < 4 || i === 5 })))).toBe(false); // 5人だがチームがまたがる
  });

  // LOOP-16
  it('writeEvery 試合ごとと最後の残りを書き込み、書き込んだ分の集計はメモリから消す', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700]]);
    const ids = ['m1', 'm2', 'm3', 'm4', 'm5'];
    const source = makeSource({ p1: ids }, Object.fromEntries(ids.map(id => [id, makeMatch(['p1', ...others(id)])])));
    const writes: Array<{ matchIds: string[]; championRows: number }> = [];

    const result = await collectMatches(source, options({
      roster, seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: [], MASTER: [] },
      writeEvery: 2,
      onWrite: async (aggregation, matchIds) => {
        // 1試合あたり 10人 × all の1ランク帯 = 10行。前の書き込みの分が残っていれば行の試合数が増える
        const rows = buildChampionRows(aggregation.championStats);
        writes.push({ matchIds: [...matchIds], championRows: rows.reduce((a, r) => a + r.games_played, 0) });
      },
    }));

    expect(writes.map(w => w.matchIds)).toEqual([['m1', 'm2'], ['m3', 'm4'], ['m5']]);
    expect(writes.map(w => w.championRows)).toEqual([20, 20, 10]);
    expect(result.matchIds).toEqual(ids);
    expect(result.aggregation.championStats.size).toBe(0);
  });

  // LOOP-17
  it('書き込みが失敗したら、そこで止めてエラーにする（その後の試合は取りに行かない）', async () => {
    const roster = makeRoster([['p1', 'PLATINUM', 1700]]);
    const ids = ['m1', 'm2', 'm3', 'm4'];
    const source = makeSource({ p1: ids }, Object.fromEntries(ids.map(id => [id, makeMatch(['p1', ...others(id)])])));

    await expect(collectMatches(source, options({
      roster, seedPools: { PLATINUM: ['p1'], EMERALD: [], DIAMOND: [], MASTER: [] },
      writeEvery: 2,
      onWrite: async () => { throw new Error('[apply_batch_result] 書き込み失敗: test'); },
    }))).rejects.toThrow('[apply_batch_result] 書き込み失敗: test');

    expect(source.getMatch.mock.calls.map(c => c[0])).toEqual(['m1', 'm2']);
  });

  // LOOP-19
  it('メインループのリクエストを、結果ごとに数える', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const roster = makeRoster([['p1', 'PLATINUM', 1700], ['p2', 'PLATINUM', 1700], ['p3', 'PLATINUM', 1700]]);
    const remake = makeMatch(['p1', ...others('remake')]);
    remake.info.participants[0].gameEndedInEarlySurrender = true;
    const noWinner = makeMatch(['p1', ...others('noWinner')]);
    noWinner.info.participants.forEach(p => { p.win = false; });
    const source = makeSource(
      { p1: ['ok1', 'remake', 'noWinner', 'missing', 'old1', 'old2'], p3: ['done'] },
      {
        ok1: makeMatch(['p1', ...others('ok1')]),
        remake,
        noWinner,
        old1: makeMatch(['p1', ...others('old1')], '16.20.1.1'),
        old2: makeMatch(['p1', ...others('old2')], '16.20.1.1'),
      },
    );
    const getIds = source.getMatchIds.getMockImplementation()!;
    source.getMatchIds.mockImplementation(async (puuid, count, startTime) => {
      if (puuid === 'p2') throw new Error('500');
      return getIds(puuid, count, startTime);
    });

    const result = await collectMatches(source, options({
      roster, processedIds: new Set(['done']),
      seedPools: { PLATINUM: ['p3', 'p2', 'p1'], EMERALD: [], DIAMOND: [], MASTER: [] },
    }));
    warn.mockRestore();

    expect(result.matchIds).toEqual(['ok1']);
    expect(result.requestStats).toEqual({
      matchIdCalls: 3, matchIdFailures: 1, playersNoNew: 1,
      matchCalls: 5, olderPatchStops: 1, newerPatchStops: 0, unknownPatchStops: 0,
      earlySurrenders: 1, invalidResults: 1, matchFailures: 1,
    });
    expect(source.getMatchIds).toHaveBeenCalledTimes(result.requestStats.matchIdCalls);
    expect(source.getMatch).toHaveBeenCalledTimes(result.requestStats.matchCalls);
  });

  // LOOP-19
  it('打ち切りを、古いパッチ・新しいパッチ・パッチ不明に分けて数える', async () => {
    // 3人がそれぞれ、古い・新しい・比べられないパッチの試合で打ち切られる。どの人も、後ろに対象パッチの試合がある
    // 新しいパッチだけ2人にして、数える先を取り違えたら回数が合わなくなるようにする
    const roster = makeRoster([
      ['p1', 'PLATINUM', 1700], ['p2', 'PLATINUM', 1700], ['p3', 'PLATINUM', 1700], ['p4', 'PLATINUM', 1700],
    ]);
    const source = makeSource(
      { p1: ['old', 'r1'], p2: ['new1', 'r2'], p3: ['odd', 'r3'], p4: ['new2', 'r4'] },
      {
        old:  makeMatch(['p1', ...others('old')], '16.20.1.1'),
        new1: makeMatch(['p2', ...others('new1')], '16.22.1.1'),
        odd:  makeMatch(['p3', ...others('odd')], 'x.y.1.1'),
        new2: makeMatch(['p4', ...others('new2')], '17.1.1.1'),
        r1: makeMatch(['p1', ...others('r1')]), r2: makeMatch(['p2', ...others('r2')]),
        r3: makeMatch(['p3', ...others('r3')]), r4: makeMatch(['p4', ...others('r4')]),
      },
    );

    const result = await collectMatches(source, options({
      roster, seedPools: { PLATINUM: ['p4', 'p3', 'p2', 'p1'], EMERALD: [], DIAMOND: [], MASTER: [] },
    }));

    expect(result.matchIds).toEqual([]);
    expect(patchStops(result.requestStats)).toEqual({ older: 1, newer: 2, unknown: 1 });
    expect(result.requestStats.matchCalls).toBe(4);
    expect(source.getMatch.mock.calls.map(c => c[0])).toEqual(['old', 'new1', 'odd', 'new2']); // 後ろの r1〜r4 は取りに行かない
  });

  // LOOP-19
  it('リクエストの内訳を1行にし、集計が0試合なら1試合あたりを - にする', () => {
    const stats = {
      matchIdCalls: 3, matchIdFailures: 1, playersNoNew: 1,
      matchCalls: 10, olderPatchStops: 2, newerPatchStops: 3, unknownPatchStops: 4,
      earlySurrenders: 5, invalidResults: 6, matchFailures: 7,
    };
    // 内訳の数字をすべて別の値にして、項目を取り違えたら文字が合わなくなるようにする（試合詳細の回数とは合わせていない）
    expect(formatRequestStats(stats, 1)).toBe(
      '試合ID一覧 3回（失敗 1 / 新しい試合なし 1） / 試合詳細 10回（集計 1 / 古いパッチで打ち切り 2 / 新しいパッチで打ち切り 3 / パッチ不明で打ち切り 4 / リメイク 5 / 勝者が1チームでない 6 / 失敗 7） / 1試合あたり 13.00回',
    );
    expect(formatRequestStats(stats, 0)).toContain('1試合あたり -回');
  });

  it('名簿のプレイヤーを使い切ったら queue_empty で終わる', async () => {
    const result = await collectMatches(makeSource({}, {}), options({}));
    expect(result.stopReason).toBe('queue_empty');
    expect(result.matchIds).toEqual([]);
  });
});

describe('formatMatchIdsStartTime', () => {
  // LOOP-24
  it('絞っていた時刻を UTC の文字にする。絞っていなければ「なし」', () => {
    expect(formatMatchIdsStartTime(1_700_000_500)).toBe('2023-11-14T22:21:40.000Z より後に終わった試合だけ');
    expect(formatMatchIdsStartTime(null)).toBe('なし');
  });
});
