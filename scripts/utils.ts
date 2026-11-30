// バッチスクリプト専用のユーティリティ関数
// フロントエンドからはインポートしないこと

// teamPosition（Riot API の値）→ レーン略称 への変換マップ
// UTILITY は SUP（サポート）として扱う
const POSITION_MAP: Record<string, string> = {
  TOP:     'TOP',
  JUNGLE:  'JG',
  MIDDLE:  'MID',
  BOTTOM:  'BOT',
  UTILITY: 'SUP',
};

/**
 * Riot API の teamPosition を DB 保存用のレーン略称に正規化する
 * 未知のポジション（"" など）は null を返す
 */
export function normalizePosition(pos: string): string | null {
  return POSITION_MAP[pos] ?? null;
}

/**
 * Riot API の gameVersion を パッチ番号（先頭2セグメント）に正規化する
 * 例: "14.21.619.9898" → "14.21"
 *
 * Data Dragon の versions.json と MATCH-V5 の gameVersion で
 * フォーマットが異なるため、このユーティリティで統一する
 */
export function normalizePatch(gameVersion: string): string {
  return gameVersion.split('.').slice(0, 2).join('.');
}

/**
 * パッチ番号（"16.23" の形）を比べる。a が b より古ければ負、同じなら 0、新しければ正を返す
 * どちらかが「数字.数字」の形でなければ null を返す（古い・新しいを決められない）
 */
export function comparePatches(a: string, b: string): number | null {
  const pa = parsePatch(a);
  const pb = parsePatch(b);
  if (!pa || !pb) return null;
  return pa.major !== pb.major ? pa.major - pb.major : pa.minor - pb.minor;
}

function parsePatch(patch: string): { major: number; minor: number } | null {
  const matched = /^(\d+)\.(\d+)$/.exec(patch);
  return matched ? { major: Number(matched[1]), minor: Number(matched[2]) } : null;
}

/**
 * 指定ミリ秒だけ待機する
 * Riot API のレート制限に合わせた待ちと、429 の再試行の待ちに使用する
 */
export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * アイテム配列（item0〜item5）を正規化してカンマ区切りの文字列に変換する
 * - 0（空スロット）を除外
 * - ソートして順序を統一（異なる購入順を同一ビルドとして集計するため）
 * 例: [3153, 0, 3031, 6675, 0, 0] → "3031,3153,6675"
 */
export function normalizeItemIds(items: number[]): string {
  return items
    .filter(id => id > 0)
    .sort((a, b) => a - b)
    .join(',');
}

/** HTTP のエラー応答。判定をメッセージの文字列ではなくステータスコードで行うために使う */
export class HttpError extends Error {
  // retryAfterSeconds は、応答の Retry-After（待つ秒数）。ないときは null
  constructor(message: string, readonly status: number, readonly retryAfterSeconds: number | null = null) {
    super(message);
    this.name = 'HttpError';
  }
}

/**
 * Riot API の 429（レート制限）エラーかを判定する
 * ステータスコードで判定する。メッセージには URL が入り、試合ID などに "429" を含むことがあるため、文字列では判定しない
 */
export function is429Error(err: unknown): boolean {
  return err instanceof HttpError && err.status === 429;
}

/**
 * 環境変数 TARGET_REGIONS（カンマ区切り）から収集対象のプラットフォームを1つ取り出す
 * 現時点は単一リージョンのみ対応。複数指定はエラーにする（将来リージョンごとのループで対応予定）
 * 例: "jp1" → "jp1" / 未指定 → "jp1" / "jp1,kr" → エラー
 */
export function parseTargetRegion(value: string | undefined): string {
  const regions = (value ?? '')
    .split(',')
    .map(r => r.trim().toLowerCase())
    .filter(r => r !== '');

  if (regions.length === 0) return 'jp1';
  if (regions.length > 1) {
    throw new Error(`TARGET_REGIONS に複数のリージョンが指定されています（${regions.join(', ')}）。現在は1リージョンのみ対応しています`);
  }
  return regions[0];
}

/**
 * 上限値の環境変数（正の整数）を読む
 * 未指定・空文字なら defaultValue を返す。不正な値はエラーにする
 */
export function parsePositiveInt(name: string, value: string | undefined, defaultValue: number | null): number | null {
  if (value === undefined || value.trim() === '') return defaultValue;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} は正の整数で指定してください（指定値: "${value}"）`);
  }
  return n;
}

/**
 * プラットフォーム（"jp1"）から、試合詳細の info.platformId と比べる値（"JP1"）を作る
 * Riot の platformId は、ホスト名のプラットフォームを大文字にしたもの（JP の試合で 2026-11-30 に確認。ほかのサーバーは未確認）
 */
export function toPlatformId(platform: string): string {
  return platform.toUpperCase();
}

export type StopReason = 'time_limit' | 'match_limit';

/**
 * バッチのループを止めるべきかを判定する（先に達した上限で止める）
 * 止める必要がなければ null を返す
 */
export function getStopReason(params: {
  elapsedMs:     number;
  maxDurationMs: number;
  totalMatches:  number;
  maxMatches:    number | null;
}): StopReason | null {
  if (params.elapsedMs >= params.maxDurationMs) return 'time_limit';
  if (params.maxMatches !== null && params.totalMatches >= params.maxMatches) return 'match_limit';
  return null;
}
