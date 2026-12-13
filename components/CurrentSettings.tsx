'use client';

// トップページの「現在の設定」（03 の 2章 SCR-01）
import { useId } from 'react';
import { TIER_NAMES } from '@/lib/constants';
import { useApiList } from '@/lib/useApiList';
import { useSavedFilters } from '@/lib/useSavedFilters';

export default function CurrentSettings() {
  // 覚えたリージョン・ランク帯を読むだけで、保存はしない（setter を使わない）。
  // レーンは表示しないが、Hook の引数の形に合わせて既定値を渡す
  const { region, tier, isReady } = useSavedFilters({ lane: 'MID', region: 'JP', tier: 'platinum_plus' });
  const patchList = useApiList<string>('/api/patches');
  // 一覧の先頭が最新（05 の 5章）。読み込み中・失敗・空のときは undefined
  const latestPatch = patchList.rows.at(0);
  // 見えている見出しを group の名前に使う（aria-label を別に付けると、読み上げで2回読まれる）
  const headingId = useId();

  return (
    <div role="group" aria-labelledby={headingId}
      className="mt-10 rounded-lg px-6 py-3 text-xs text-center"
      style={{ background: '#111827' }}>
      <div id={headingId} className="mb-1" style={{ color: '#6b7280' }}>現在の設定</div>
      <div className="flex gap-6 items-center justify-center">
        {/* 保存値を読み終える前に既定値を出すと、覚えた値に一瞬で入れ替わって見えるため、読み終えてから出す */}
        {isReady && <span style={{ color: '#4ade80' }}>● {region}</span>}
        <span style={{ color: '#9ca3af' }}>Patch {latestPatch ?? '-'}</span>
        {isReady && <span style={{ color: '#9ca3af' }}>{TIER_NAMES[tier]}</span>}
      </div>
    </div>
  );
}
