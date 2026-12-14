import type { AgentOverview } from '@api/agent.ts';
import { SCREENS } from '@api/screens.ts';
import type { UsageSummary } from '@api/usage.ts';
import { type MouseEvent as ReactMouseEvent, useEffect, useMemo, useState } from 'react';

import { api } from '../lib/api.ts';
import { useEvery } from '../lib/awake.tsx';
import { ago } from '../lib/format.ts';
import { badgeOf, mergeNotices, notices, useNotices } from '../lib/notices.ts';
import { KEYS, readJson, readText, writeJson, writeText } from '../lib/storage.ts';
import { liveView, useLive } from '../lib/stream.ts';
import { toggleTheme, useTheme } from '../lib/theme.ts';
import { SUBTITLES } from '../shell/screen-views.tsx';
import { linkTarget } from '../shell/routes.ts';
import { shell } from '../shell/shell.ts';
import { Arrow, Bell, Logo, Moon, Sun, TAB_ICONS, Tool } from './icons.tsx';
import { maintainDialog, useMaintain } from './maintain-store.ts';
import { PlatformSwitcher } from './PlatformSwitcher.tsx';
import { batteryView, type ChipView, chipView, isUsageSummary } from './views.ts';

/**
 * 공통 상단바(`ui.css` 가 꾸민다): 브랜드 · 플랫폼 전환 · 탭 · 에이전트 상태 칩 ·
 * 버전 · 사용량 배터리 · 알림함 · 플랫폼 관리 · 테마. 단축키는 셸(`Shell.tsx`)이 받는다.
 * `active` 는 지금 화면 id.
 */
export function TopBar({ active }: { readonly active: string }) {
  return (
    <header className="top" id="topbar">
      <a className="brand" href="/home" title="Dev Agent">
        <div className="logo">
          <Logo />
        </div>
        <div>
          <div className="t">Dev Agent</div>
          <div className="s" id="brandSub">
            {SUBTITLES[active] ?? '에이전트 플랫폼'}
          </div>
        </div>
      </a>
      <PlatformSwitcher active={active} />
      <nav className="nav">
        {SCREENS.map((s) => (
          <a key={s.id} href={s.path} title={s.label} aria-label={s.label} className={active === s.id ? 'on' : ''}>
            {TAB_ICONS[s.id]?.()}
            <span className="nl">{s.label}</span> <span className="k">Alt+{s.key}</span>
          </a>
        ))}
      </nav>
      <div className="strip" id="strip">
        <AgentChip />
        <LiveChip screen={active} />
      </div>
      <div className="right" id="topRight">
        <Version />
        <Battery />
        <Notices />
        <MaintainButton />
        <ThemeButton />
      </div>
    </header>
  );
}

function AgentChip() {
  // 화면을 옮길 때 「확인 중…」 으로 깜빡이지 않게 직전 값을 먼저 그린다(곧 서버 값으로 갱신)
  // 저장 형식은 옛 화면과 같다({k, text})
  const [view, setView] = useState<ChipView>(() => {
    const c = readJson<{ k?: string; text?: string }>(KEYS.chip, 'session');
    return c?.text ? { cls: c.k ?? '', text: c.text } : { cls: '', text: '에이전트 상태 확인 중…' };
  });
  useEvery(async () => {
    let ov: AgentOverview | null = null;
    try {
      ov = await api.agentOverview();
    } catch {
      ov = null;
    }
    const v = chipView(ov);
    setView(v);
    if (ov !== null) {
      writeJson(KEYS.chip, { k: v.cls, text: v.text }, 'session');
    }
  }, 30_000);
  return (
    <a className={`chip ${view.cls}`} id="agentChip" href="/agent" title="에이전트 대시보드로 이동">
      <span className="dot" />
      <span>{view.text}</span>
      <span style={{ opacity: 0.6 }}>
        <Arrow />
      </span>
    </a>
  );
}

/** 실시간 이벤트를 받는 화면(리서치)의 연결 상태 — 그 화면이 보일 때만 */
function LiveChip({ screen }: { readonly screen: string }) {
  const st = useLive(screen);
  if (st === null) {
    return null;
  }
  const v = liveView(st);
  return (
    <span className={v.cls} id="live">
      <span className="dot" />
      <span>{v.text}</span>
    </span>
  );
}

function Version() {
  const [v, setV] = useState(() => readText(KEYS.version, 'session') ?? '');
  useEffect(() => {
    api
      .status()
      .then((st) => {
        setV(st.version);
        writeText(KEYS.version, st.version, 'session');
      })
      .catch(() => {});
  }, []);
  return (
    <a className="ver" id="verTag" href="/settings#s=system" title="Dev Agent 버전 — 설정 > 시스템">
      {v ? `v${v}` : ''}
    </a>
  );
}

function Battery() {
  // 화면을 옮길 때 비었다 채워지지 않게 직전 값을 먼저(모양이 맞을 때만 — 옛 화면이 오류 응답을 저장했을 수 있다)
  const [d, setD] = useState<UsageSummary | null | undefined>(() => {
    const cached = readJson<unknown>(KEYS.usage, 'session');
    return isUsageSummary(cached) ? cached : undefined;
  });
  useEvery(async () => {
    try {
      const u = await api.usage();
      setD(isUsageSummary(u) ? u : null);
      writeJson(KEYS.usage, u, 'session');
    } catch {
      setD(null);
    }
  }, 60_000);
  if (d === undefined) {
    return null;
  }
  const b = batteryView(d);
  return (
    <a id="usageBattery" className={`battery ${b.cls}`} href="/home" title={b.title}>
      <span className="bat">
        <i style={{ width: `${b.width}%` }} />
      </span>
      <span className="lbl">{b.label}</span>
    </a>
  );
}

function Notices() {
  const st = useNotices();
  const all = useMemo(() => mergeNotices(st.local, st.server), [st.local, st.server]);
  const badge = badgeOf(all, st.local.seen);
  useEvery(async () => {
    try {
      notices.setServer((await api.notifications()).items);
    } catch {
      // 다음 조회에서 다시
    }
  }, 60_000);
  // 바깥을 누르거나 Esc 면 닫는다
  useEffect(() => {
    if (!st.open) {
      return;
    }
    const close = () => notices.setOpen(false);
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        close();
      }
    };
    document.addEventListener('click', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('keydown', esc);
    };
  }, [st.open]);

  const onPanelClick = (e: ReactMouseEvent) => {
    e.stopPropagation();
    // 알림의 링크(/research#r=… 등, 옛 기록의 /research.html#… 도)는 탭 이동으로, `#maintain` 은 플랫폼 관리 창으로.
    // 위에서 전파를 막아 문서의 링크 가로채기가 못 보므로 여기서 직접 한다
    const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (a === null || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) {
      return;
    }
    const href = a.getAttribute('href') ?? '';
    if (href === '#maintain') {
      e.preventDefault();
      notices.setOpen(false);
      void maintainDialog.open();
      return;
    }
    const t = linkTarget(href, location.href, location.origin);
    if (t !== null) {
      e.preventDefault();
      notices.setOpen(false);
      shell.open(t);
    }
  };

  return (
    <div className="notice-wrap">
      <button
        type="button"
        className="icon-btn"
        id="noticeBtn"
        title={badge.count ? `새 알림 ${badge.count}건 (Alt+N)` : '알림 (Alt+N)'}
        onClick={(e) => {
          e.stopPropagation();
          notices.setOpen(!st.open);
        }}
      >
        <Bell />
        {badge.count ? <span className={`nbadge${badge.hot ? ` ${badge.hot}` : ''}`}>{badge.count > 99 ? '99+' : badge.count}</span> : null}
      </button>
      <div className={`notice-panel${st.open ? ' open' : ''}`} id="noticePanel" onClick={onPanelClick}>
        <div className="nhead">
          <b>알림</b>
          <span className="nc" id="noticeCount">
            {all.length ? `${all.length}건` : ''}
          </span>
          <button type="button" className="btn sm" id="noticeClear" onClick={() => notices.clear()}>
            비우기
          </button>
        </div>
        <div className="nlist" id="noticeList">
          {!st.open ? null : all.length === 0 ? (
            <div className="nempty">
              알림이 없습니다.
              <br />
              에이전트·리서치 진행 상황과 저장·재적재·실패 같은 화면 알림이 여기에 쌓입니다.
            </div>
          ) : (
            all.map((n, i) => {
              const cls = `nitem ${n.k}${n.t > st.seenAtOpen ? ' new' : ''}`;
              const inner = (
                <>
                  <span className="nd" />
                  <div className="nb">
                    <div className="nm">{n.m}</div>
                    {n.b ? <div className="nx">{n.b}</div> : null}
                    <div className="nt" title={new Date(n.t).toLocaleString('ko-KR', { hour12: false })}>
                      {ago(n.t)}
                      {n.src ? ` · ${n.src}` : ''}
                    </div>
                  </div>
                </>
              );
              return n.link ? (
                <a key={`${n.t}-${i}`} className={cls} href={n.link}>
                  {inner}
                </a>
              ) : (
                <div key={`${n.t}-${i}`} className={cls}>
                  {inner}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

function MaintainButton() {
  const { info, lastEnabled } = useMaintain();
  useEvery(() => maintainDialog.refresh(), 60_000);
  // 「재시작 적용」 뒤 다시 열렸으면 하던 대화로 돌아온다
  useEffect(() => {
    if (readText(KEYS.maintReopen, 'session') === '1') {
      writeText(KEYS.maintReopen, null, 'session');
      void maintainDialog.open();
    }
  }, []);
  const enabled = info === null ? lastEnabled : info.enabled;
  const running = info?.enabled === true && info.runningId !== null;
  return (
    <button
      type="button"
      className={`icon-btn${running ? ' run' : ''}`}
      id="maintBtn"
      title={`${running ? '플랫폼 관리 — 작업 중' : '플랫폼 관리'} (Alt+M)`}
      hidden={!enabled}
      onClick={() => void maintainDialog.open()}
    >
      <Tool />
    </button>
  );
}

function ThemeButton() {
  const theme = useTheme();
  return (
    <button type="button" className="icon-btn" id="themeBtn" title="테마 전환 (Alt+T)" onClick={toggleTheme}>
      {theme === 'dark' ? <Sun /> : <Moon />}
    </button>
  );
}
