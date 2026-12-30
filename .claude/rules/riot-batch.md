---
paths:
  - "scripts/**"
  - ".github/workflows/**"
  - "supabase/migrations/**"
---

# Riot API・バッチ

- Riot API キー（Personal Key。2026-11-08 に Development Key から変更）のレート制限は 20 req/秒・100 req/2分。上限はコードに固定で書かず、応答ヘッダーから読む（`scripts/rateLimiter.ts`。Personal Key では、送った時刻の間隔が 1.2 秒になる）。429 は Retry-After に従い、なければ指数バックオフ（1s → 2s → 4s → 8s）。詳しくは 02 の「Riot API」
- 試合の生データは保存せず、メモリ上で集計してから書き込む（ストレージ節約）
- 書き込みは DB 関数 `apply_batch_result` で1トランザクション・加算方式。収集済み試合は `processed_matches` で重複除外する。書き込みをやり直すのは、時間の上限で取り消されたとき（SQLSTATE 57014）だけ（詳しくは 02 ステップ6）
