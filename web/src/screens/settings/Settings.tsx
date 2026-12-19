import './settings.css';

import { type ReactNode, useEffect, useRef, useState } from 'react';

import { Shown } from '../../lib/awake.tsx';
import type { ScreenProps } from '../../shell/screen-views.tsx';
import { AgentCard } from './AgentCard.tsx';
import { AutomationCard } from './AutomationCard.tsx';
import { McpCard } from './McpCard.tsx';
import { PortsCard } from './PortsCard.tsx';
import { ProjectsCard } from './ProjectsCard.tsx';
import { ProjectSettings } from './ProjectSettings.tsx';
import { projectOf, sectionHash, type SectionId, sectionOf, SECTIONS } from './sections.ts';
import { SkillsCard } from './SkillsCard.tsx';
import { SystemCard } from './SystemCard.tsx';

/**
 * 설정 화면: 왼쪽 구획 목록 · 오른쪽 고른 구획(주소 `#s=<구획>`). 구획 목록은 보통 링크라 셸이 같은 화면의 `#` 만 바꾼다.
 * 탭 셸처럼 한 번 연 구획은 지우지 않고 가려 둔다 — 다른 구획을 보고 와도 쓰던 폼·고른 모델이 남는다. 처음 여는 구획은 그때 그린다.
 * 가려진 구획은 `Shown` 이 쉬게 한다(연동 카드의 주기 조회 등).
 * 구성 묶음을 가져오면 `reload` 를 올려 그려 둔 카드가 모두 다시 읽는다. MCP 서버를 바꾸면 연동 카드만 다시 읽는다(`ports`).
 */
export function Settings({ hash }: ScreenProps) {
  const sec = sectionOf(hash);
  // 대상 프로젝트 구획의 `&p=<경로>` — 그 프로젝트의 설정 칸을 연다(다른 구획으로 옮기거나 「닫기」면 닫힌다)
  const picked = projectOf(hash);
  const [opened, setOpened] = useState<readonly SectionId[]>([sec]);
  // 처음 고른 구획을 그리는 그 차례에 연 것으로 친다(그리는 도중의 상태 갱신 — 조건이 있어 한 번만 다시 그린다)
  const shown = opened.includes(sec) ? opened : [...opened, sec];
  if (shown !== opened) {
    setOpened(shown);
  }
  const [reload, setReload] = useState(0);
  const [ports, setPorts] = useState(0);

  const body = (id: SectionId): ReactNode => {
    switch (id) {
      case 'system':
        return (
          <>
            <SystemCard onImported={() => setReload((n) => n + 1)} />
            <PortsCard reload={reload + ports} />
          </>
        );
      case 'agent':
        return <AgentCard reload={reload} />;
      case 'projects':
        return (
          <>
            <ProjectsCard reload={reload} />
            {/* 주소의 &p= 로 고른 프로젝트의 설정 칸 — 프로젝트가 바뀌면 새로 그린다(입력칸이 남지 않게) */}
            {picked === null ? null : <ProjectSettings key={picked} path={picked} reload={reload} />}
          </>
        );
      case 'automation':
        return <AutomationCard reload={reload} />;
      case 'skills':
        return <SkillsCard reload={reload} />;
      case 'mcp':
        return <McpCard reload={reload} onChanged={() => setPorts((n) => n + 1)} />;
    }
  };

  return (
    <div className="wrap scr-settings">
      <div className="sgrid">
        <nav className="snav" aria-label="설정 구획">
          {SECTIONS.map((s) => (
            <a
              key={s.id}
              href={`/settings${sectionHash(s.id)}`}
              data-sec={s.id}
              className={s.id === sec ? 'on' : undefined}
              aria-current={s.id === sec ? 'page' : undefined}
            >
              {s.label}
            </a>
          ))}
        </nav>
        <div className="spane" data-sec={sec}>
          {SECTIONS.filter((s) => shown.includes(s.id)).map((s) => (
            <Shown key={s.id} when={s.id === sec}>
              <SectionBox id={s.id} shown={s.id === sec}>
                {body(s.id)}
              </SectionBox>
            </Shown>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * 구획 하나를 담는 칸. 가려질 때 그 안에 열린 창(모달 dialog)을 닫는다 — 셸의 `ScreenBox` 와 같은 까닭(보이지 않는 모달이 문서 전체를 막는다).
 */
function SectionBox({ id, shown, children }: { readonly id: SectionId; readonly shown: boolean; readonly children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!shown) {
      box.current?.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach((d) => d.close());
    }
  }, [shown]);
  return (
    <div className="ssec" data-sec={id} hidden={!shown} ref={box}>
      {children}
    </div>
  );
}
