import { RateLimiter, parseRateLimits, type RateWindow } from './rateLimiter';
import { sleep, is429Error, HttpError } from './utils';
import type { MatchDto, LeagueEntryDto, LeagueListDto } from './types';

// Riot API のリージョン別エンドポイント定義
// jp1 は asia ルーティングを使用する
const PLATFORM_TO_ROUTING: Record<string, string> = {
  jp1:   'asia',
  kr:    'asia',
  na1:   'americas',
  euw1:  'europe',
  eune1: 'europe',
};

// 最初の応答が届くまでに使う、キー全体の上限（Personal Key の値。01 の制約）
// 応答が届いた後は、応答ヘッダーの上限に置き換える
const DEFAULT_APP_LIMITS: RateWindow[] = [{ limit: 100, seconds: 120 }, { limit: 20, seconds: 1 }];
// 429 に Retry-After がないときのエクスポネンシャルバックオフ初期待機時間
const INITIAL_BACKOFF_MS = 1000;
// 429 の Retry-After（秒）に従って待つ上限。キー全体の上限の期間（2分）より少し長くする。
// これより長い値が返っても、1回の呼び出しがいつまでも終わらないことがないようにする
export const MAX_RETRY_AFTER_SECONDS = 130;
// Retry-After の秒数に足す余裕（秒未満の切り捨てと、届くまでの時間の分）
const RETRY_AFTER_MARGIN_MS = 1000;
const MAX_RETRIES = 4;
// 1回の呼び出しの時間切れ（ふだんの応答は 0.1秒ほど）。応答が止まると時間上限の確認に進めず、
// 時間上限を大きく超えるため（システムテスト ST-04 で 17分の上限に対して 31分動いた）
export const REQUEST_TIMEOUT_MS = 10_000;

/**
 * エラー文に入れる URL の PUUID を先頭8文字だけにする
 * GitHub Actions のログは公開リポジトリでは誰でも読めるため、プレイヤーの ID をそのまま出さない
 */
export function maskUrl(url: string): string {
  return url.replace(/\/by-puuid\/([^/?]{8})[^/?]*/, '/by-puuid/$1...');
}

/**
 * 429 の応答の Retry-After（待つ秒数）を読む
 * ヘッダーがない・0以上の整数でないときは null を返す（呼び出し側は、指数バックオフで待つ）
 */
export function parseRetryAfter(header: string | null): number | null {
  if (header === null || !/^\d+$/.test(header.trim())) return null;
  return Number(header.trim());
}

export class RiotClient {
  private readonly apiKey: string;
  private readonly platform: string;
  private readonly routing: string;
  // 上限は接続先（ホスト）ごとに別に数えられる（2026-11-29 に応答ヘッダーの使用回数で確認）ので、ホストごとに持つ
  private readonly appLimiters = new Map<string, RateLimiter>();
  // API ごとの上限。キーは「ホスト＋API の名前」
  private readonly methodLimiters = new Map<string, RateLimiter>();

  constructor(platform: string) {
    const key = process.env.RIOT_API_KEY;
    if (!key) throw new Error('RIOT_API_KEY が設定されていません');

    this.apiKey   = key;
    this.platform = platform;
    this.routing  = PLATFORM_TO_ROUTING[platform];
    if (!this.routing) throw new Error(`不明なプラットフォーム: ${platform}`);
  }

  // APIキーが有効かどうかを事前検証する
  // 失効している場合はバッチ全体を即座に失敗させる（長時間実行後の失敗を防ぐため）
  async validateApiKey(): Promise<void> {
    console.log('[RiotClient] APIキーの有効性を検証中...');
    try {
      await this.get<unknown>(
        `https://${this.platform}.api.riotgames.com/lol/status/v4/platform-data`, 'status'
      );
      console.log('[RiotClient] APIキー検証OK');
    } catch (err) {
      // 失効したキーは 403、誤ったキーは 401 が返る（システムテスト ST-05 で確認）
      if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
        throw new Error('Riot APIキーが無効または失効しています。GitHub Secrets を更新してください。');
      }
      throw err;
    }
  }

  // LEAGUE-V4: ランク帯別プレイヤー一覧を取得する（シード用）
  async getLeagueEntries(
    queue: string,
    tier: string,
    division: string,
    page = 1
  ): Promise<LeagueEntryDto[]> {
    const url = `https://${this.platform}.api.riotgames.com/lol/league/v4/entries/${queue}/${tier}/${division}?page=${page}`;
    return this.fetchWithRetry<LeagueEntryDto[]>(() => this.get(url, 'league-entries'));
  }

  // LEAGUE-V4: Master 以上のリーグを丸ごと取得する（entries エンドポイントは Master 以上に対応していないため）
  async getApexLeague(
    queue: string,
    tier: 'challenger' | 'grandmaster' | 'master'
  ): Promise<LeagueListDto> {
    const url = `https://${this.platform}.api.riotgames.com/lol/league/v4/${tier}leagues/by-queue/${queue}`;
    return this.fetchWithRetry<LeagueListDto>(() => this.get(url, `league-${tier}`));
  }

  // MATCH-V5: プレイヤーの直近試合IDリストを取得する
  // startTime（エポック秒）を渡すと、その時刻より後に終わった試合だけが返る
  // （比べる相手は試合の終了時刻。2026-11-29 に実際の試合で確認: 終了の1秒後までは返り、5秒後からは返らない）
  async getMatchIds(puuid: string, count = 20, startTime: number | null = null): Promise<string[]> {
    const filter = startTime === null ? '' : `&startTime=${startTime}`;
    const url = `https://${this.routing}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?queue=420&count=${count}${filter}`;
    return this.fetchWithRetry<string[]>(() => this.get(url, 'match-ids'));
  }

  // MATCH-V5: 試合詳細を取得する
  async getMatch(matchId: string): Promise<MatchDto> {
    const url = `https://${this.routing}.api.riotgames.com/lol/match/v5/matches/${matchId}`;
    return this.fetchWithRetry<MatchDto>(() => this.get(url, 'match'));
  }

  // 共通 GET メソッド（レート制限の待ちと時間切れを内包）
  // method は API の名前。API ごとの上限を分けて数えるために使う
  private async get<T>(url: string, method: string): Promise<T> {
    const host = new URL(url).host;
    const appLimiter = this.limiterFor(this.appLimiters, host, DEFAULT_APP_LIMITS);
    // API ごとの上限は、最初の応答が届くまで分からないので、空（制限なし）で始める。その間もキー全体の上限は守る
    const methodLimiter = this.limiterFor(this.methodLimiters, `${host} ${method}`, []);
    // 送る時刻を決めて記録するまで await をはさまない（RateLimiter.record のコメント）
    const now = Date.now();
    const sendAt = Math.max(appLimiter.nextAllowedAt(now), methodLimiter.nextAllowedAt(now));
    appLimiter.record(sendAt);
    methodLimiter.record(sendAt);
    if (sendAt > now) await sleep(sendAt - now);

    // 応答の本文を読み終えるまでを時間切れの対象にする
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        headers: { 'X-Riot-Token': this.apiKey },
        signal:  controller.signal,
      });

      // 上限は、失敗の応答（429 など）にも付く。読めなければ、今の上限のまま使う
      const appLimits = parseRateLimits(res.headers.get('x-app-rate-limit'));
      if (appLimits) appLimiter.setWindows(appLimits);
      const methodLimits = parseRateLimits(res.headers.get('x-method-rate-limit'));
      if (methodLimits) methodLimiter.setWindows(methodLimits);

      if (!res.ok) {
        throw new HttpError(
          `Riot API エラー: ${res.status} ${res.statusText} [${maskUrl(url)}]`,
          res.status,
          parseRetryAfter(res.headers.get('retry-after')),
        );
      }

      return (await res.json()) as T;
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(`Riot API タイムアウト: ${REQUEST_TIMEOUT_MS / 1000}秒以内に応答がありません [${maskUrl(url)}]`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private limiterFor(limiters: Map<string, RateLimiter>, key: string, defaults: RateWindow[]): RateLimiter {
    let limiter = limiters.get(key);
    if (!limiter) {
      limiter = new RateLimiter(defaults);
      limiters.set(key, limiter);
    }
    return limiter;
  }

  // 429 のみ自動リトライ、それ以外は即 throw する
  // 待つ時間は、応答に Retry-After があればその秒数（＋余裕）、なければ 1s → 2s → 4s → 8s
  private async fetchWithRetry<T>(fn: () => Promise<T>): Promise<T> {
    let backoff = INITIAL_BACKOFF_MS;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (!is429Error(err) || attempt === MAX_RETRIES) throw err;

        // is429Error が true なら HttpError。Retry-After があるときは、バックオフではなくその時間を待つ
        // （上限の期間が明けるまでは、短い間隔で再試行しても 429 が続き、違反の回数だけが増えるため）
        const retryAfter = err instanceof HttpError ? err.retryAfterSeconds : null;
        const waitMs = retryAfter === null
          ? backoff
          : Math.min(retryAfter, MAX_RETRY_AFTER_SECONDS) * 1000 + RETRY_AFTER_MARGIN_MS;
        console.warn(
          `[RiotClient] 429 レート制限 → ${waitMs}ms 後にリトライ (${attempt + 1}/${MAX_RETRIES})`
        );
        await sleep(waitMs);
        backoff *= 2; // 1s → 2s → 4s → 8s
      }
    }

    throw new Error('unreachable');
  }
}
