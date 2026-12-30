import { supabase } from './supabase';
import type { AggregationMap, AggregationResult } from './aggregator';
import { sleep } from './utils';

// item_build_stats には書き込まない（2026-11-11 にユーザーの判断。02 ステップ6）
// アイテムビルドを使う機能（要件・画面・API）がまだなく、1パッチで 500MB を超えるおそれがあるため（06 の未決事項 Q-9）
// 使う機能を作るときに、容量とあわせて設計し直す。集計の仕組み（aggregator）と表はそのまま残す
export const WRITE_ITEM_BUILDS = false;

// 書き込みが API の時間の上限（8秒）で取り消されたとき（SQLSTATE 57014）に、やり直す前に待つ時間。要素の数がやり直す回数（02 ステップ6）
// 取り消された書き込みは何も残さず、やり直しが二重になっても apply_batch_result が処理済みの試合として弾くので、二重には加算されない
export const WRITE_TIMEOUT_RETRY_WAITS_MS = [10_000, 30_000];
const STATEMENT_TIMEOUT_SQLSTATE = '57014';

// Supabase（PostgREST）は1回の SELECT で最大1000件までしか返さないため、ページ単位で取得する
const SELECT_PAGE_SIZE = 1000;

// 集計マップのキーは "championId|lane|patch|region|rankTier[|enemy:N or |items:...]"（aggregator.ts の makeKey）

/** champion_stats 用の行に変換する */
export function buildChampionRows(map: AggregationMap) {
  return Array.from(map.entries()).map(([key, val]) => {
    const [championId, lane, , , rankTier] = key.split('|');
    return {
      champion_id:  Number(championId),
      lane,
      rank_tier:    rankTier,
      games_played: val.gamesPlayed,
      wins:         val.wins,
    };
  });
}

/** counter_stats 用の行に変換する */
export function buildCounterRows(map: AggregationMap) {
  return Array.from(map.entries()).map(([key, val]) => {
    const [championId, lane, , , rankTier, enemyPart] = key.split('|');
    return {
      champion_id:       Number(championId),
      enemy_champion_id: Number(enemyPart.replace('enemy:', '')),
      lane,
      rank_tier:         rankTier,
      games_played:      val.gamesPlayed,
      wins:              val.wins,
    };
  });
}

/** item_build_stats 用の行に変換する */
export function buildItemRows(map: AggregationMap) {
  return Array.from(map.entries()).map(([key, val]) => {
    const [championId, lane, , , rankTier, itemPart] = key.split('|');
    return {
      champion_id:  Number(championId),
      lane,
      rank_tier:    rankTier,
      item_ids:     itemPart.replace('items:', ''),
      games_played: val.gamesPlayed,
      wins:         val.wins,
    };
  });
}

/**
 * 1回のバッチ実行の結果を DB に書き込む（DB 関数 apply_batch_result、005 マイグレーション）
 * - 各行は自分の rank_tier を持つ（1試合が複数のランク帯に加算されるため）
 * - 集計3テーブルは既存値に加算し、processed_matches に試合IDを記録する
 * - すべて1トランザクション。処理済みの試合が含まれていたらエラーになり、何も書き込まれない
 * - 時間の上限で取り消されたときだけ、待ってからやり直す（WRITE_TIMEOUT_RETRY_WAITS_MS）。ほかのエラーはやり直さない
 */
export async function applyBatchResult(
  aggregation: AggregationResult,
  matchIds: string[],
  patch: string,
  region: string
): Promise<{ championRows: number; counterRows: number; itemRows: number }> {
  const championRows = buildChampionRows(aggregation.championStats);
  const counterRows  = buildCounterRows(aggregation.counterStats);
  const itemRows     = WRITE_ITEM_BUILDS ? buildItemRows(aggregation.itemBuildStats) : [];

  for (let attempt = 0; ; attempt++) {
    const { error } = await supabase.rpc('apply_batch_result', {
      p_patch:         patch,
      p_region:        region,
      p_champion_rows: championRows,
      p_counter_rows:  counterRows,
      p_item_rows:     itemRows,
      p_match_ids:     matchIds,
    });
    if (!error) break;

    const waitMs = error.code === STATEMENT_TIMEOUT_SQLSTATE ? WRITE_TIMEOUT_RETRY_WAITS_MS[attempt] : undefined;
    if (waitMs === undefined) throw new Error(`[apply_batch_result] 書き込み失敗: ${error.message}`);
    console.warn(`[apply_batch_result] 書き込みが時間の上限で取り消されたため、${waitMs / 1000}秒後にやり直します（やり直し ${attempt + 1}回目）: ${error.message}`);
    await sleep(waitMs);
  }

  return {
    championRows: championRows.length,
    counterRows:  counterRows.length,
    itemRows:     itemRows.length,
  };
}

/**
 * 試合を少しずつ書き込み、書き込み終えた試合数を数える（02 ステップ6・7）
 * write が失敗したら、その回の試合は数えない（書き込まれていないため）。written() は失敗した後も、それまでの数を返す
 */
export function createChunkWriter(patch: string, region: string) {
  let written = 0;
  return {
    async write(aggregation: AggregationResult, matchIds: string[]) {
      const counts = await applyBatchResult(aggregation, matchIds, patch, region);
      written += matchIds.length;
      return counts;
    },
    written: () => written,
  };
}

// 古いパッチを消すときの1回の上限（DB 関数 archive_old_patches、006 マイグレーション）。API の時間の上限（8秒）に収めるため
const ARCHIVE_ROWS_PER_CALL = 20000;

/**
 * 今のパッチより古いパッチ（直前のパッチも含む）の item_build_stats と processed_matches を消す（要件 FR-23、02 ステップ2）
 * champion_stats・counter_stats は残す。1回で消すのは最大 ARCHIVE_ROWS_PER_CALL 行で、0 が返るまで繰り返す
 * 戻り値は消した行の合計
 */
export async function archiveOldPatches(currentPatch: string): Promise<number> {
  let total = 0;
  for (;;) {
    const { data, error } = await supabase.rpc('archive_old_patches', {
      p_current_patch: currentPatch,
      p_limit:         ARCHIVE_ROWS_PER_CALL,
    });
    if (error) throw new Error(`[archive_old_patches] 古いパッチの削除に失敗: ${error.message}`);
    const deleted = Number(data ?? 0);
    total += deleted;
    if (deleted === 0) return total;
  }
}

/**
 * 同じパッチ・リージョンの前回までの実行で覚えた、試合ID一覧を絞る時刻（エポック秒）を読む
 * collection_logs.match_ids_start_time の最も新しい値。なければ null
 * 読めないとき（列がまだない・DB のエラー）、値が時刻として読めない・今より後のときは、警告を出して null を返す
 * （絞り込みは無駄を減らすためのもので、なくても収集はできる。null なら、その実行の中で覚え直す）
 */
export async function getSavedMatchIdsStartTime(patch: string, region: string): Promise<number | null> {
  try {
    const { data, error } = await supabase
      .from('collection_logs')
      .select('match_ids_start_time')
      .eq('patch', patch)
      .eq('region', region)
      .not('match_ids_start_time', 'is', null)
      .order('match_ids_start_time', { ascending: false })
      .limit(1);
    if (error) throw new Error(error.message);

    const value: unknown = data?.[0]?.match_ids_start_time;
    if (value === undefined || value === null) return null;
    const seconds = typeof value === 'string' ? Math.floor(Date.parse(value) / 1000) : NaN;
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > Date.now() / 1000) {
      console.warn(`[collection_logs] 絞り込みの時刻が使えない値のため、使わない: ${String(value)}`);
      return null;
    }
    return seconds;
  } catch (err) {
    console.warn('[collection_logs] 絞り込みの時刻の取得に失敗（絞り込みなしで始める）:', err);
    return null;
  }
}

/**
 * 今回の実行で覚えた、試合ID一覧を絞る時刻（エポック秒）を、collection_logs の今回の行に残す
 * 失敗しても続ける（次の実行が覚え直すだけ）。終了の記録（status など）とは別の更新にして、
 * この列の書き込みの失敗（列がまだないなど）が、終了の記録を巻き込まないようにする
 */
export async function saveMatchIdsStartTime(logId: number | null, startTime: number | null): Promise<void> {
  if (logId === null || startTime === null) return;
  try {
    const { error } = await supabase
      .from('collection_logs')
      .update({ match_ids_start_time: new Date(startTime * 1000).toISOString() })
      .eq('id', logId);
    if (error) throw new Error(error.message);
  } catch (err) {
    console.warn('[collection_logs] 絞り込みの時刻の記録に失敗（処理は継続）:', err);
  }
}

/**
 * processed_matches から処理済み試合IDのセットを取得する
 * BFS キュー追加前の重複チェックに使用する
 */
export async function getProcessedMatchIds(patch: string): Promise<Set<string>> {
  const ids = new Set<string>();

  for (let from = 0; ; from += SELECT_PAGE_SIZE) {
    const { data, error } = await supabase
      .from('processed_matches')
      .select('match_id')
      .eq('patch', patch)
      .order('match_id')
      .range(from, from + SELECT_PAGE_SIZE - 1);

    if (error) throw new Error(`[processed_matches] 取得失敗: ${error.message}`);
    for (const row of data ?? []) ids.add(row.match_id);
    if (!data || data.length < SELECT_PAGE_SIZE) break;
  }

  return ids;
}
