import { test, expect, type Page } from '@playwright/test';
import { shot } from '../support/shot.ts';
import { collectConsoleErrors } from '../support/console.ts';
import { openScreen } from '../support/screen.ts';

// TC-055: the platform switcher next to the brand (Dev · Research · Video Agent). The QA instance runs with
// FORGESTEAD_PEERS=off (start-app.sh), so the server reports the other two as off; a running one is stubbed through
// GET /api/platforms. Nothing is ever opened at the stubbed address (another product may really listen there).
const RESEARCH = 'http://127.0.0.1:8780/';

function stubbed(running: boolean) {
  return {
    platforms: [
      { id: 'dev', name: 'Dev Agent', label: '개발', current: true, running: true, url: 'http://127.0.0.1:8778/', port: 8778, version: '9.9.9' },
      running
        ? { id: 'research', name: 'Research Agent', label: '연구', current: false, running: true, url: RESEARCH, port: 8780, version: '0.2.0' }
        : { id: 'research', name: 'Research Agent', label: '연구', current: false, running: false, url: null, port: null, version: null },
      { id: 'video', name: 'Video Agent', label: '영상', current: false, running: false, url: null, port: null, version: null },
    ],
  };
}

const row = (page: Page, id: string) => page.locator(`#platformMenu [role="menuitem"][data-platform="${id}"]`);
// The menu fades in: wait for the animation before a screenshot (a shot taken mid-way shows the page through the menu).
const settled = (page: Page) => page.waitForFunction(() => (document.querySelector('#platformPop')?.getAnimations().length ?? 0) === 0);
const focused = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.platform ?? document.activeElement?.id ?? '');

test('TC-055 플랫폼 전환: 열 때만 부르고, 지금 제품은 「지금」, 꺼진 제품은 비활성, 키보드로 오가고 Esc 로 닫는다', { tag: ['@core'] }, async ({ page }, testInfo) => {
  const errors = collectConsoleErrors(page);
  let calls = 0;
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/platforms') calls++;
  });
  const ui = await openScreen(page, '/home');
  await expect(ui.getByRole('heading', { name: /이슈 에이전트/ })).toBeVisible();
  const btn = ui.locator('#platformBtn');
  await expect(btn).toHaveAttribute('aria-label', '플랫폼 전환');
  await expect(btn).toHaveAttribute('aria-haspopup', 'menu');
  await expect(btn).toHaveAttribute('aria-expanded', 'false');
  // Not polled: nothing asked before the menu is opened.
  await page.waitForTimeout(1000);
  expect(calls).toBe(0);

  await btn.click();
  const menu = ui.locator('#platformMenu');
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute('aria-busy', 'false');
  expect(calls).toBe(1);
  await expect(btn).toHaveAttribute('aria-expanded', 'true');
  await expect(menu.locator('[role="menuitem"]')).toHaveCount(3);
  // This product: 「지금」 with its version, not selectable.
  await expect(row(page, 'dev')).toContainText('Dev Agent');
  await expect(row(page, 'dev')).toContainText('개발');
  await expect(row(page, 'dev')).toContainText('지금');
  await expect(row(page, 'dev')).toContainText(/v\d+\.\d+\.\d+/);
  await expect(row(page, 'dev')).toHaveAttribute('aria-current', 'page');
  await expect(row(page, 'dev')).toHaveAttribute('aria-disabled', 'true');
  // The others are off (the QA instance does not look for them): disabled, no address.
  for (const id of ['research', 'video']) {
    await expect(row(page, id)).toHaveAttribute('aria-disabled', 'true');
    await expect(row(page, id)).not.toHaveAttribute('href', /.*/);
    await expect(row(page, id)).toContainText('꺼짐 · 실행하면 여기서 옮겨 갈 수 있습니다');
  }
  await expect(row(page, 'research')).toContainText('연구');
  await expect(row(page, 'video')).toContainText('영상');
  await settled(page);
  await shot(page, testInfo, 'menu-open');

  // Keyboard: focus is on the first row, arrows move through every row (disabled ones too), wrap around.
  expect(await focused(page)).toBe('dev');
  await page.keyboard.press('ArrowDown');
  expect(await focused(page)).toBe('research');
  await page.keyboard.press('ArrowDown');
  expect(await focused(page)).toBe('video');
  await page.keyboard.press('Enter'); // a disabled row does nothing
  await expect(menu).toBeVisible();
  await page.keyboard.press('ArrowDown');
  expect(await focused(page)).toBe('dev');
  await page.keyboard.press('End');
  expect(await focused(page)).toBe('video');
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(btn).toHaveAttribute('aria-expanded', 'false');
  expect(await focused(page)).toBe('platformBtn');

  // Enter on the button opens it again (and asks again); a click outside closes it.
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await expect.poll(() => calls).toBe(2);
  await page.mouse.click(640, 600);
  await expect(menu).toBeHidden();
  expect(errors).toEqual([]);
});

test('TC-055 플랫폼 전환: 떠 있는 다른 제품은 그 주소로 옮겨 가는 링크, 못 불렀으면 안내와 다시 시도', { tag: ['@core'] }, async ({ page }, testInfo) => {
  const errors = collectConsoleErrors(page);
  let mode: 'running' | 'fail' = 'running';
  await page.route('**/api/platforms', (route) =>
    mode === 'fail' ? route.fulfill({ status: 500, body: 'down' }) : route.fulfill({ json: stubbed(true) }),
  );
  const ui = await openScreen(page, '/agent');
  await ui.locator('#platformBtn').click();
  await expect(row(page, 'research')).toHaveAttribute('href', RESEARCH);
  await expect(row(page, 'research')).not.toHaveAttribute('aria-disabled', /.*/);
  await expect(row(page, 'research')).toContainText('v0.2.0');
  await expect(row(page, 'video')).toHaveAttribute('aria-disabled', 'true');
  await expect(ui.locator('#platformNote')).toHaveText('');
  await settled(page);
  await shot(page, testInfo, 'research-running');
  await page.keyboard.press('Escape');

  // The list cannot be loaded: the others are disabled, a note and 「다시 시도」.
  mode = 'fail';
  await ui.locator('#platformBtn').click();
  await expect(ui.locator('#platformNote')).toHaveText('플랫폼 목록을 불러오지 못했습니다');
  for (const id of ['research', 'video']) {
    await expect(row(page, id)).toHaveAttribute('aria-disabled', 'true');
    await expect(row(page, id)).toContainText('상태를 알 수 없음');
  }
  const retry = ui.locator('#platformMenu').getByRole('menuitem', { name: '다시 시도' });
  await expect(retry).toBeVisible();
  await settled(page);
  await shot(page, testInfo, 'load-error');
  mode = 'running';
  await retry.click();
  await expect(row(page, 'research')).toHaveAttribute('href', RESEARCH);
  await expect(ui.locator('#platformNote')).toHaveText('');
  await expect(retry).toHaveCount(0);
  await settled(page);
  await shot(page, testInfo, 'retried');
  // A stubbed answer of the wrong shape counts as a failure too (the top bar must not go down).
  await page.unroute('**/api/platforms');
  await page.route('**/api/platforms', (route) => route.fulfill({ json: { ok: false, result: '찾을 수 없습니다.' } }));
  await page.keyboard.press('Escape');
  await ui.locator('#platformBtn').click();
  await expect(ui.locator('#platformNote')).toHaveText('플랫폼 목록을 불러오지 못했습니다');
  await expect(ui.locator('#topbar')).toBeVisible();
  expect(errors.filter((e) => !e.includes('500'))).toEqual([]);
});

test('TC-055 플랫폼 전환: 연 채로 창이 초점을 다시 얻으면 한 번 다시 부른다(닫혀 있으면 묻지 않는다)', { tag: ['@core'] }, async ({ page }) => {
  const errors = collectConsoleErrors(page);
  let running = true;
  let calls = 0;
  await page.route('**/api/platforms', (route) => {
    calls++;
    return route.fulfill({ json: stubbed(running) });
  });
  const ui = await openScreen(page, '/home');
  await expect(ui.getByRole('heading', { name: /이슈 에이전트/ })).toBeVisible();
  const btn = ui.locator('#platformBtn');
  const menu = ui.locator('#platformMenu');
  await btn.click();
  await expect(row(page, 'research')).toHaveAttribute('href', RESEARCH);
  expect(calls).toBe(1);

  // Research went down while the menu stayed open: coming back to the window asks again, the link goes away.
  running = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(row(page, 'research')).toHaveAttribute('aria-disabled', 'true');
  await expect(row(page, 'research')).not.toHaveAttribute('href', /.*/);
  expect(calls).toBe(2);
  // visibilitychange right after focus (switching back to the tab sends both) is one ask, not two.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(300);
  expect(calls).toBe(2);
  // Closed: no asking on focus.
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await page.waitForTimeout(600);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForTimeout(300);
  expect(calls).toBe(2);
  expect(errors).toEqual([]);
});

test('TC-055 플랫폼 전환: 알림함을 열거나 단축키로 화면을 옮기면 닫힌다', { tag: ['@core'] }, async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.route('**/api/platforms', (route) => route.fulfill({ json: stubbed(true) }));
  const ui = await openScreen(page, '/home');
  await expect(ui.getByRole('heading', { name: /이슈 에이전트/ })).toBeVisible();
  const btn = ui.locator('#platformBtn');
  const menu = ui.locator('#platformMenu');
  // Alt+N opens the notice panel and closes the menu (focus goes back to the button, not a hidden row).
  await btn.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Alt+N');
  await expect(ui.locator('#noticePanel')).toHaveClass(/\bopen\b/);
  await expect(menu).toBeHidden();
  expect(await focused(page)).toBe('platformBtn');
  // Opening the menu from the keyboard closes the notice panel.
  await page.keyboard.press('ArrowDown');
  await expect(menu).toBeVisible();
  await expect(ui.locator('#noticePanel')).not.toHaveClass(/\bopen\b/);
  // A shell shortcut to another screen closes the menu.
  expect(await focused(page)).toBe('dev');
  await page.keyboard.press('Alt+2');
  await expect(page).toHaveURL(/\/agent/);
  await expect(menu).toBeHidden();
  expect(await focused(page)).toBe('platformBtn');
  expect(errors).toEqual([]);
});

test('TC-055 플랫폼 전환: 줄에 초점을 둔 채 Alt+M 으로 플랫폼 관리 창을 열고 닫으면 초점이 단추로 돌아온다', { tag: ['@core'] }, async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.route('**/api/platforms', (route) => route.fulfill({ json: stubbed(true) }));
  // The QA instance runs with MAINTAIN_ENABLED=false: stub the window's two reads so Alt+M opens it.
  await page.route(
    (url) => url.pathname === '/api/maintain',
    (route) =>
      route.fulfill({
        json: { enabled: true, runningId: null, runningThread: null, threads: [], models: ['opus'], defaultModel: 'opus', repo: '/stub', limited: false, limitUntil: null },
      }),
  );
  await page.route(
    (url) => url.pathname === '/api/maintain/status',
    (route) => route.fulfill({ json: { enabled: true, busy: false, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, dirty: 0, files: [], head: 'abc1234 stub', unpushed: [] } }),
  );
  const ui = await openScreen(page, '/home');
  await expect(ui.getByRole('heading', { name: /이슈 에이전트/ })).toBeVisible();
  const menu = ui.locator('#platformMenu');
  const dialog = ui.locator('dialog.maint');
  await ui.locator('#platformBtn').focus();
  await page.keyboard.press('Enter');
  await expect(row(page, 'dev')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(row(page, 'research')).toBeFocused();
  // The window is modal and gives focus back on close to what had it when it opened: that must not be a row the menu
  // hides as it closes (focus would fall to the start of the document).
  await page.keyboard.press('Alt+M');
  await expect(dialog).toBeVisible();
  await expect(menu).toBeHidden();
  await expect(ui.locator('#mtInput')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect.poll(() => focused(page)).toBe('platformBtn');
  expect(errors).toEqual([]);
});

test('TC-055 390px: 전환 단추는 브랜드 옆 첫 줄(44px), 메뉴는 화면 안', { tag: ['@core'] }, async ({ page }, testInfo) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const ui = await openScreen(page, '/home');
  await expect(ui.getByRole('heading', { name: /이슈 에이전트/ })).toBeVisible();
  const btn = ui.locator('#platformBtn');
  const b = (await btn.boundingBox())!;
  const brand = (await ui.locator('.top .brand').boundingBox())!;
  expect(b.width).toBeGreaterThanOrEqual(44);
  expect(b.height).toBeGreaterThanOrEqual(44);
  expect(Math.abs(b.y + b.height / 2 - (brand.y + brand.height / 2))).toBeLessThan(4);
  expect(b.x).toBeGreaterThan(brand.x + brand.width - 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await btn.click();
  const pop = ui.locator('#platformPop');
  await expect(pop).toBeVisible();
  await expect(ui.locator('#platformMenu')).toHaveAttribute('aria-busy', 'false');
  const p = (await pop.boundingBox())!;
  expect(p.x).toBeGreaterThanOrEqual(0);
  expect(p.x + p.width).toBeLessThanOrEqual(391);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await settled(page);
  await shot(page, testInfo, 'narrow-menu');
  expect(errors).toEqual([]);
});

// 601~720px: the switcher button made the one-row top bar overflow (theme and bell pushed off screen); tab names
// are hidden there now, icons only.
test('TC-055 660px: 한 줄 상단바가 넘치지 않고 종·테마 단추가 화면 안, 탭은 아이콘만', { tag: ['@core'] }, async ({ page }, testInfo) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 660, height: 800 });
  const ui = await openScreen(page, '/home');
  await expect(ui.getByRole('heading', { name: /이슈 에이전트/ })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(660);
  for (const id of ['#platformBtn', '#noticeBtn', '#themeBtn']) {
    const box = (await ui.locator(id).boundingBox())!;
    expect(box.x + box.width, id).toBeLessThanOrEqual(660);
  }
  await expect(ui.locator('nav.nav a .nl').first()).toBeHidden();
  await ui.locator('#platformBtn').click();
  await expect(ui.locator('#platformMenu')).toHaveAttribute('aria-busy', 'false');
  const p = (await ui.locator('#platformPop').boundingBox())!;
  expect(p.x + p.width).toBeLessThanOrEqual(660);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(660);
  await settled(page);
  await shot(page, testInfo, 'mid-660');
  expect(errors).toEqual([]);
});
