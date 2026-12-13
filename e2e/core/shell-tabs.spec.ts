import { test, expect, type Frame } from '@playwright/test';
import { shot } from '../support/shot.ts';
import { collectConsoleErrors } from '../support/console.ts';
import { openScreen, screenFrame } from '../support/screen.ts';

// The workspace screen's empty state (core runs on an empty DB).
const WORKSPACE_MARKER = /폴더를 등록하면|작업 공간이 꺼져/;
// Tab -> a text that only that screen shows once it is loaded. React screens share one document, so a marker is looked
// up among visible elements only (a hidden screen or a closed dialog may hold the same word — the workspace dialog's 「스킬」).
const TABS = [
  { name: '에이전트', path: '/agent', marker: '세션을 선택하세요' },
  { name: '리서치', path: '/research', marker: '아직 스레드가 없습니다' },
  { name: '작업 공간', path: '/workspace', marker: WORKSPACE_MARKER },
  { name: '메신저', path: '/messenger', marker: '메신저 알림' },
  { name: '설정', path: '/settings', marker: '설치 점검' },
] as const;

// The web app is the window's document: one top bar, every screen drawn in the same document.
test('TC-006 홈에서 여섯 탭을 차례로 이동한다', { tag: ['@core'] }, async ({ page }, testInfo) => {
  const errors = collectConsoleErrors(page);
  let ui: Frame = await openScreen(page, '/home');
  await expect(ui.locator('#verTag')).toHaveText(/^v\d+\.\d+\.\d+/);
  await expect(ui.getByRole('heading', { name: /이슈 에이전트/ })).toBeVisible();
  await expect(page).toHaveURL(/\/home$/);
  await shot(page, testInfo, 'home');

  for (const tab of TABS) {
    await ui.locator('nav.nav a', { hasText: tab.name }).click();
    ui = await screenFrame(page);
    await expect(ui.getByText(tab.marker).filter({ visible: true }).first()).toBeVisible();
    // The address follows the shown tab; the tab is marked in the top bar.
    await expect(page).toHaveURL(new RegExp(`${tab.path}(#.*)?$`));
    await expect(ui.locator('nav.nav a.on')).toHaveText(new RegExp(tab.name));
    await shot(page, testInfo, `tab-${tab.path.replace(/\W/g, '')}`);
  }

  await ui.locator('nav.nav a', { hasText: '홈' }).click();
  ui = await screenFrame(page);
  await expect(ui.getByRole('heading', { name: /이슈 에이전트/ })).toBeVisible();
  await expect(ui.locator('#verTag')).toHaveText(/^v\d+\.\d+\.\d+/);
  await shot(page, testInfo, 'home-again');

  // Back goes to the previous tab without reloading it (a screen stays drawn once opened).
  await page.goBack();
  await expect(page).toHaveURL(/\/settings$/);
  ui = await screenFrame(page);
  await expect(ui.getByText('설치 점검').filter({ visible: true }).first()).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/messenger$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/workspace(#.*)?$/);
  // Every screen is drawn in the page itself — no frame is ever created.
  expect(await page.locator('iframe').count()).toBe(0);
  expect(errors).toEqual([]);
});

test('TC-006 옛 화면 주소는 화면 앱의 같은 화면으로 열린다(# 유지)', { tag: ['@core'] }, async ({ page }) => {
  const errors = collectConsoleErrors(page);
  // Old documents opened outside the app (bookmarks, notification links) move into the app.
  await page.goto('/research.html#r=1');
  await expect(page).toHaveURL(/\/research#r=1$/);
  const ui = await screenFrame(page);
  await expect(ui.getByText('아직 스레드가 없습니다').filter({ visible: true }).first()).toBeVisible();
  expect(new URL(ui.url()).hash).toBe('#r=1');
  // The server sends an old address to the new one (notification links: /agent.html#ref=…).
  await page.goto('/agent.html#ref=qa-group%2Fqa-sample%231');
  await expect(page).toHaveURL(/\/agent(#.*)?$/);
  await expect(page.getByText('세션을 선택하세요').filter({ visible: true }).first()).toBeVisible();
  // Notification links (/workspace.html#w=…&t=…) keep opening the screen with the #.
  await page.goto('/workspace.html#w=1&t=2');
  await expect(page).toHaveURL(/\/workspace#w=1&t=2$/);
  await expect(page.getByText(WORKSPACE_MARKER).filter({ visible: true }).first()).toBeVisible();
  expect(await page.locator('iframe').count()).toBe(0);
  await page.goto('/messenger.html');
  await expect(page).toHaveURL(/\/messenger$/);
  await expect(page.getByText('메신저 알림').filter({ visible: true }).first()).toBeVisible();
  // The first screen.
  await page.goto('/');
  await expect(page).toHaveURL(/\/home$/);
  expect(errors).toEqual([]);
});

test('TC-006 작업 공간에서 단축키로 다른 화면에 오면 단축키가 그 화면의 상단바로 간다', { tag: ['@core'] }, async ({ page }) => {
  const errors = collectConsoleErrors(page);
  const ws = await openScreen(page, '/workspace');
  await expect(ws.getByText(WORKSPACE_MARKER).filter({ visible: true }).first()).toBeVisible();
  await ws.locator('body').click({ position: { x: 5, y: 200 } });
  await page.keyboard.press('Alt+5');
  await expect(page).toHaveURL(/\/messenger$/);
  await expect(page.getByText('메신저 알림').filter({ visible: true }).first()).toBeVisible();
  // The next shortcut reaches the top bar (the hidden workspace screen does not keep the keyboard).
  await page.keyboard.press('Alt+N');
  await expect(page.locator('#noticePanel')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#noticePanel')).toBeHidden();
  expect(errors).toEqual([]);
});

// macOS: Option+digit/letter types another character, so `key` is '¡' / '™' / '†' / 'Dead' while `code` keeps the key
// position. Playwright's keyboard always sends the US `key`, so the mac form is sent as a trusted key event over CDP —
// with its `text`, so a key that is not a shortcut types its character like on a Mac.
test('TC-006 macOS 꼴 Alt 단축키(key 가 ¡·™·†·Dead)는 입력 칸 밖에서 탭·테마·알림함을 열고, 입력 칸 안에서는 글자를 친다', { tag: ['@core'] }, async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await openScreen(page, '/messenger');
  await expect(page.getByText('메신저 알림').filter({ visible: true }).first()).toBeVisible();
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { seenKeys: string[] }).seenKeys = seen;
    document.addEventListener('keydown', (e) => seen.push(`${e.key}|${e.code}|${e.altKey}`), true);
  });
  const cdp = await page.context().newCDPSession(page);
  // A dead key (Option+N) types nothing on key down: it is sent without text.
  const option = async (key: string, code: string, keyCode: number) => {
    const ev = { modifiers: 1, key, code, windowsVirtualKeyCode: keyCode };
    const text = key === 'Dead' ? {} : { text: key, unmodifiedText: key };
    await cdp.send('Input.dispatchKeyEvent', { type: key === 'Dead' ? 'rawKeyDown' : 'keyDown', ...ev, ...text });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...ev });
  };
  const html = page.locator('html');
  await option('¡', 'Digit1', 49);
  await expect(page).toHaveURL(/\/home$/);
  // The page did see the mac form (not a US '1').
  expect(await page.evaluate(() => (window as unknown as { seenKeys: string[] }).seenKeys[0])).toBe('¡|Digit1|true');
  await option('™', 'Digit2', 50);
  await expect(page).toHaveURL(/\/agent(#.*)?$/);
  const theme = (await html.getAttribute('data-theme')) ?? '';
  await option('†', 'KeyT', 84);
  await expect(html).not.toHaveAttribute('data-theme', theme);
  const flipped = (await html.getAttribute('data-theme')) ?? '';
  await option('Dead', 'KeyN', 78);
  await expect(page.locator('#noticePanel')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#noticePanel')).toBeHidden();

  // Inside a text box the Option character wins: † (US Option+T) and @ (German Option+L) are typed, the theme stays.
  await option('£', 'Digit3', 51);
  await expect(page).toHaveURL(/\/research(#.*)?$/);
  const q = page.locator('#qIn');
  await q.click();
  await option('†', 'KeyT', 84);
  await option('@', 'KeyL', 76);
  await expect(q).toHaveValue('†@');
  await expect(html).toHaveAttribute('data-theme', flipped);
  await expect(page).toHaveURL(/\/research(#.*)?$/);
  // Windows/Linux Alt+1 (key '1') still switches tabs from inside the text box.
  await page.keyboard.press('Alt+1');
  await expect(page).toHaveURL(/\/home$/);
  expect(errors).toEqual([]);
});
