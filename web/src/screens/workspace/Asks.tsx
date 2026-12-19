import type { WorkspacePending } from '@api/workspace.ts';
import { memo, useState } from 'react';

import { Check, X } from '../../ui/icons.tsx';

/** 확인 카드의 답: 허용 · 이번 요청 동안 그 도구는 계속 허용 · 거부(전할 말) */
export type AskAct = 'allow' | 'always' | 'deny';

/**
 * 「확인 후 실행」 카드: 세션이 파일 수정·명령 실행을 하려 하면 서버가 대기 항목을 만든다(대화 조회의 `pending`). 입력칸 위에 띄운다.
 * 대화 영역과 따로 그린다 — 진행 표시가 2초마다 다시 그려져도 치던 거부 사유가 지워지지 않게(카드는 확인 id 로 구분한다).
 * 답한 카드는 부모가 바로 뺀다(두 번 누르거나 늦게 온 조회 응답으로 되살아나지 않게).
 */
export function Asks({
  pending,
  onDecide,
}: {
  readonly pending: readonly WorkspacePending[];
  readonly onDecide: (id: number, act: AskAct, message: string) => void;
}) {
  if (pending.length === 0) {
    return null;
  }
  return (
    <div className="wasks">
      {pending.map((p) => (
        <AskCard key={p.id} p={p} onDecide={onDecide} />
      ))}
    </div>
  );
}

const AskCard = memo(function AskCard({
  p,
  onDecide,
}: {
  readonly p: WorkspacePending;
  readonly onDecide: (id: number, act: AskAct, message: string) => void;
}) {
  const [msg, setMsg] = useState('');
  return (
    <div className="wask" data-ask={p.id}>
      <div className="ah">
        <b>실행 전 확인</b>
        <code>{p.tool}</code>
        <span title={p.summary}>{p.summary}</span>
      </div>
      {p.detail && p.detail !== p.summary ? <pre>{p.detail}</pre> : <div style={{ height: 8 }} />}
      <div className="ab">
        <button type="button" className="btn sm primary" data-act="allow" onClick={() => onDecide(p.id, 'allow', '')}>
          <Check />
          허용
        </button>
        <button
          type="button"
          className="btn sm"
          data-act="always"
          title={`이번 요청이 끝날 때까지 ${p.tool} 은(는) 다시 묻지 않습니다`}
          onClick={() => onDecide(p.id, 'always', '')}
        >
          이번 요청은 {p.tool} 계속 허용
        </button>
        <input
          className="in"
          placeholder="거부할 때 전할 말(선택) — 예: 그 파일은 건드리지 마"
          maxLength={300}
          value={msg}
          onChange={(e) => setMsg(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onDecide(p.id, 'deny', msg.trim());
            }
          }}
        />
        <button type="button" className="btn sm danger" data-act="deny" onClick={() => onDecide(p.id, 'deny', msg.trim())}>
          <X />
          거부
        </button>
      </div>
    </div>
  );
});
