// トップページ（SCR-01）の「現在の設定」（03 の 2章）のテスト
// テスト名の先頭の ID は docs/07_ui-test-spec.html の項目 ID と対応する
// 期待結果は設計書（03 の 2章・5章、05 の 5章）から決めている
//
// 画面の部品の探し方: 「現在の設定」は、名前が「現在の設定」の group。中の値は span の文字で読む（07 の 8章 T-10）
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Home from './page';

// next/link・next/navigation は App Router の外では動かないため差し替える（AppHeader が使う）
vi.mock('next/link', () => ({
  default: ({ href, children, className }: { href: string; children?: ReactNode; className?: string }) => (
    <a href={href} className={className}>{children}</a>
  ),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
}));

const KEY = 'lol-pick-tool:filters';

// /api/patches の応答（05 の 5章: 新しい順）。先頭が最新
const PATCHES = ['16.23', '16.22', '16.21'];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function toUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, 'http://localhost');
  if (input instanceof URL) return input;
  return new URL(input.url, 'http://localhost');
}

// 呼ばれた URL を順に記録する
let calls: URL[] = [];

function installFetchMock(patches: () => Response | Promise<Response>): void {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = toUrl(input);
    calls.push(url);
    if (url.pathname === '/api/patches') return patches();
    return jsonResponse({ error: 'Not Found' }, 404);
  }));
}

// 遅れて来る余分な呼び出しと描画を待つ（待たずに確かめると、変わる前の表示で合格してしまう）
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
}

// 「現在の設定」の中の値を、表示の順に返す。span の外に余分な文字（レーンなど）があれば、ここで不合格にする
function settingsIn(container: HTMLElement): string[] {
  const group = within(container).getByRole('group', { name: '現在の設定' });
  const values = Array.from(group.querySelectorAll('span')).map((span) => span.textContent ?? '');
  expect(group.textContent).toBe(`現在の設定${values.join('')}`);
  return values;
}

function shownSettings(): string[] {
  return settingsIn(document.body);
}

// main の中の、「現在の設定」より前の文字（03 の 2章のモックアップの文言）
const MAIN_TEXT_BEFORE_SETTINGS =
  'Champion Selection Assistant何をしますか？使用したい機能を選んでください'
  + '⚔️先出しピックレーンを選んで強いチャンピオンを確認'
  + '🛡️カウンターピック相手を選んでカウンターを確認';

// main の文字の全体を比べる（どんな文言でも、余分な表示があれば不合格にするため）
function expectMainText(settings: string[]): void {
  expect(screen.getByRole('main').textContent).toBe(`${MAIN_TEXT_BEFORE_SETTINGS}現在の設定${settings.join('')}`);
}

// エラーの表示がないこと: alert がなく、main の文字が決まった文言と「現在の設定」だけ
function expectNoErrorShown(settings: string[]): void {
  expect(screen.queryAllByRole('alert')).toHaveLength(0);
  expectMainText(settings);
}

describe('トップページの「現在の設定」（03 の 2章 SCR-01）', () => {
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    localStorage.clear();
    // React の警告（ハイドレーションの食い違い・描画中の例外など）は console.error に出る
    consoleError = vi.spyOn(console, 'error');
    installFetchMock(() => jsonResponse(PATCHES));
  });

  afterEach(() => {
    // 後始末を先に済ませてから判定する（判定が先だと、失敗したときに画面と差し替えが次のテストに残る）。
    // 画面を外すとき（アンマウント）に出る警告も数える
    cleanup();
    const errorCalls = consoleError.mock.calls.length;
    consoleError.mockRestore();
    vi.unstubAllGlobals();
    localStorage.clear();
    expect(errorCalls).toBe(0);
  });

  it('TP-01 保存値がないとき、既定のリージョン・ランク帯と、最新のパッチを表示する', async () => {
    render(<Home />);
    await waitFor(() => {
      expect(shownSettings()).toStrictEqual(['● JP', 'Patch 16.23', 'Platinum+']);
    });
    await settle();
    expect(shownSettings()).toStrictEqual(['● JP', 'Patch 16.23', 'Platinum+']);
  });

  it('TP-02 保存値があるとき、覚えたリージョン・ランク帯を表示する（レーンは表示しない）', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, lane: 'SUP', region: 'KR', tier: 'master_plus' }));
    render(<Home />);
    await waitFor(() => {
      expect(shownSettings()).toStrictEqual(['● KR', 'Patch 16.23', 'Master+']);
    });
    await settle();
    expect(shownSettings()).toStrictEqual(['● KR', 'Patch 16.23', 'Master+']);
  });

  it('TP-03 保存値の一部が許可値にないとき、その項目だけ既定値を表示する', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, lane: 'MID', region: 'XX', tier: 'diamond_plus' }));
    render(<Home />);
    await waitFor(() => {
      expect(shownSettings()).toStrictEqual(['● JP', 'Patch 16.23', 'Diamond+']);
    });
  });

  it('TP-04 パッチの一覧を取得できないとき、パッチは「Patch -」で、エラーは表示しない', async () => {
    installFetchMock(() => jsonResponse({ error: 'Internal Server Error' }, 500));
    localStorage.setItem(KEY, JSON.stringify({ v: 1, lane: 'MID', region: 'NA', tier: 'all' }));
    render(<Home />);
    await waitFor(() => {
      expect(calls.filter((url) => url.pathname === '/api/patches')).toHaveLength(1);
    });
    await settle();
    expect(shownSettings()).toStrictEqual(['● NA', 'Patch -', '全体']);
    expectNoErrorShown(['● NA', 'Patch -', '全体']);
  });

  it('TP-05 パッチの一覧が空のとき、パッチは「Patch -」で、エラーは表示しない', async () => {
    installFetchMock(() => jsonResponse([]));
    render(<Home />);
    await waitFor(() => {
      expect(calls.filter((url) => url.pathname === '/api/patches')).toHaveLength(1);
    });
    await settle();
    expect(shownSettings()).toStrictEqual(['● JP', 'Patch -', 'Platinum+']);
    expectNoErrorShown(['● JP', 'Patch -', 'Platinum+']);
  });

  it.each([
    { name: '保存値なし', saved: null },
    { name: '保存値あり', saved: JSON.stringify({ v: 1, lane: 'JG', region: 'EUW', tier: 'diamond_plus' }) },
    { name: '使えない保存値', saved: '{"v":2,"region":"KR"}' },
  ])('TP-06 開いただけでは保存値を書き換えず、呼ぶ API は /api/patches の1回だけ（$name）', async ({ saved }) => {
    if (saved !== null) localStorage.setItem(KEY, saved);
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem');
    render(<Home />);
    await waitFor(() => {
      expect(shownSettings()).toHaveLength(3);
    });
    await settle();
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBe(saved);
    expect(calls.map((url) => url.pathname)).toStrictEqual(['/api/patches']);
    setItem.mockRestore();
    removeItem.mockRestore();
  });

  it('TP-07 保存値を読み終える前（サーバーで描いた HTML）には、リージョン・ランク帯を出さない', () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, lane: 'MID', region: 'KR', tier: 'master_plus' }));
    const html = renderToString(<Home />);
    const container = document.createElement('div');
    container.innerHTML = html;
    // 名前（aria-labelledby）を引けるように、文書につないでから探す
    document.body.appendChild(container);
    // group がなければ、getByRole が例外を投げて不合格になる
    try {
      expect(settingsIn(container)).toStrictEqual(['Patch -']);
    } finally {
      container.remove();
    }
  });

  it('TP-08 機能を選ぶ2つのリンクがある', async () => {
    render(<Home />);
    await settle();
    const main = screen.getByRole('main');
    const hrefs = Array.from(main.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toStrictEqual(['/first-pick', '/counter-pick']);
  });
});
