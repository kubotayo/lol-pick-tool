// Riot API のレート制限に合わせて、リクエストを送ってよい時刻を決める
// 上限は Riot API の応答ヘッダーから読む（キーの種類が変わっても、コードを変えずに合わせるため。02「Riot API」）

/** 上限の1つ分。seconds 秒のあいだに limit 回まで */
export interface RateWindow {
  limit:   number; // 回数（1以上の整数）
  seconds: number; // 期間の秒数（1以上の整数）
}

// 期間の境目のずれを吸収する余裕。Riot 側の期間は最初のリクエストが届いた時刻から始まり、
// 届くまでの時間はリクエストごとに違うので、送った時刻だけで数えると、期間の終わりぎりぎりで1回多くなることがある
export const WINDOW_MARGIN_MS = 1000;

/**
 * 応答ヘッダー（X-App-Rate-Limit・X-Method-Rate-Limit）の値を読む
 * 形は「回数:秒数」のカンマ区切り（例: "100:120,20:1"）
 * ヘッダーがない・形が違うときは null を返す（呼び出し側は、今の上限をそのまま使う）
 */
export function parseRateLimits(header: string | null): RateWindow[] | null {
  if (header === null) return null;
  const windows: RateWindow[] = [];
  for (const part of header.split(',')) {
    const matched = /^(\d+):(\d+)$/.exec(part.trim());
    if (!matched) return null;
    const limit = Number(matched[1]);
    const seconds = Number(matched[2]);
    if (limit <= 0 || seconds <= 0) return null;
    windows.push({ limit, seconds });
  }
  return windows.length > 0 ? windows : null;
}

/**
 * 送った時刻の記録から、次に送ってよい時刻を決める
 * - 間隔をそろえる: 前に送った時刻から「期間 ÷ 回数」（上限が複数あれば最も長いもの）をあける。
 *   まとめて送って長く待つより、上限ぎりぎりの時間を短くできる
 * - 期間の上限を守る: どの「期間＋余裕」の中でも、送る回数が上限を超えないようにする
 * 上限が空のときは、制限しない
 */
export class RateLimiter {
  private windows: RateWindow[];
  // 送った（送ると決めた）時刻。古い順。上限の回数のうち最大のものの分だけ持つ
  private readonly sentAt: number[] = [];

  constructor(windows: RateWindow[] = []) {
    this.windows = windows;
  }

  setWindows(windows: RateWindow[]): void {
    this.windows = windows;
  }

  /** now（ミリ秒）以降で、次に送ってよい最も早い時刻 */
  nextAllowedAt(now: number): number {
    let at = now;
    const last = this.sentAt[this.sentAt.length - 1];
    for (const w of this.windows) {
      const windowMs = w.seconds * 1000;
      if (last !== undefined) at = Math.max(at, last + windowMs / w.limit);
      // limit 回前に送った時刻から「期間＋余裕」が過ぎるまでは、次を送らない
      const oldest = this.sentAt[this.sentAt.length - w.limit];
      if (oldest !== undefined) at = Math.max(at, oldest + windowMs + WINDOW_MARGIN_MS);
    }
    return Math.ceil(at);
  }

  /**
   * at（ミリ秒）に送ると決めたことを記録する
   * nextAllowedAt と続けて（間に await をはさまずに）呼ぶ。同時に複数のリクエストを送る作りにしても、
   * 同じ時刻を2つのリクエストに渡さないため
   */
  record(at: number): void {
    this.sentAt.push(at);
    const keep = Math.max(1, ...this.windows.map(w => w.limit));
    if (this.sentAt.length > keep) this.sentAt.splice(0, this.sentAt.length - keep);
  }
}
