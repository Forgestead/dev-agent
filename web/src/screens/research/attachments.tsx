import { type ClipboardEvent, type CSSProperties, type DragEvent, useEffect, useRef, useState } from 'react';

import { api, errorText } from '../../lib/api.ts';
import { toast } from '../../ui/toast.tsx';

/**
 * 질문에 붙이는 이미지(붙여넣기 · 끌어놓기 · 버튼). 고르는 즉시 서버에 올려 임시 이름을 받아 두고(`POST /api/research/attach`),
 * 질문을 보낼 때 그 이름들을 함께 보낸다. 모델은 저장된 파일을 직접 열어 본다. 새 질문과 후속 질문이 따로 쓴다.
 */
export const ATT_MAX = 6;
const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp)$/;
const ACCEPT = 'image/png,image/jpeg,image/gif,image/webp';

export interface Att {
  readonly key: number;
  /** 미리보기(브라우저 안의 주소) */
  readonly url: string;
  /** 서버가 정한 임시 이름(올리는 중이면 null) */
  readonly name: string | null;
  readonly label: string;
}

export interface Attachments {
  readonly list: readonly Att[];
  /** 올리는 중인 것이 있는가 */
  readonly pending: boolean;
  /** 접수 때 보낼 이름(쉼표 구분) */
  readonly names: string;
  add(files: readonly File[]): Promise<void>;
  remove(key: number): void;
  clear(): void;
  /** 파일 고르기 창 */
  pick(): void;
  /** 입력칸에 붙일 처리기(붙여넣기·끌어놓기)와 끌어 올리는 중인지 */
  readonly dropping: boolean;
  readonly textareaProps: {
    readonly onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
    readonly onDragOver: (e: DragEvent<HTMLTextAreaElement>) => void;
    readonly onDragLeave: () => void;
    readonly onDrop: (e: DragEvent<HTMLTextAreaElement>) => void;
  };
}

let seq = 0;

export function useAttachments(): Attachments {
  const [list, setList] = useState<readonly Att[]>([]);
  // 올리는 동안 개수 확인·결과 반영은 지금 목록을 봐야 한다(그리기 전의 값)
  const cur = useRef<readonly Att[]>([]);
  const [dropping, setDropping] = useState(false);
  const update = (next: readonly Att[]) => {
    cur.current = next;
    setList(next);
  };
  const remove = (key: number) => {
    const a = cur.current.find((x) => x.key === key);
    if (a !== undefined) {
      URL.revokeObjectURL(a.url);
    }
    update(cur.current.filter((x) => x.key !== key));
  };
  const clear = () => {
    cur.current.forEach((a) => URL.revokeObjectURL(a.url));
    update([]);
  };
  // 화면을 떠나면 미리보기 주소를 놓아준다
  useEffect(() => () => cur.current.forEach((a) => URL.revokeObjectURL(a.url)), []);

  const add = async (files: readonly File[]) => {
    for (const f of files) {
      if (!IMAGE_TYPE.test(f.type)) {
        toast('이미지 파일만 첨부할 수 있습니다(PNG · JPG · GIF · WebP)', 'err');
        continue;
      }
      if (cur.current.length >= ATT_MAX) {
        toast(`이미지는 질문 하나에 ${ATT_MAX}개까지 첨부할 수 있습니다`, 'err');
        break;
      }
      const key = ++seq;
      update([...cur.current, { key, url: URL.createObjectURL(f), name: null, label: f.name || '붙여넣은 이미지' }]);
      const drop = (msg: string) => {
        toast(msg, 'err');
        remove(key);
      };
      try {
        const r = await api.research.attach(f);
        if (r.ok) {
          // 올리는 동안 뺐으면 그대로 둔다
          update(cur.current.map((a) => (a.key === key ? { ...a, name: r.name } : a)));
        } else {
          drop(r.result || '첨부 실패');
        }
      } catch (e) {
        drop(`첨부 실패: ${errorText(e)}`);
      }
    }
  };

  const pick = () => {
    const i = document.createElement('input');
    i.type = 'file';
    i.accept = ACCEPT;
    i.multiple = true;
    i.onchange = () => void add([...(i.files ?? [])]);
    i.click();
  };

  const images = (fl: FileList | null | undefined) => [...(fl ?? [])].filter((f) => f.type.startsWith('image/'));
  return {
    list,
    pending: list.some((a) => a.name === null),
    names: list
      .map((a) => a.name)
      .filter((n): n is string => n !== null)
      .join(','),
    add,
    remove,
    clear,
    pick,
    dropping,
    textareaProps: {
      // 글 붙여넣기는 그대로 둔다
      onPaste: (e) => {
        const fs = images(e.clipboardData?.files);
        if (fs.length > 0) {
          e.preventDefault();
          void add(fs);
        }
      },
      onDragOver: (e) => {
        if ([...(e.dataTransfer?.types ?? [])].includes('Files')) {
          e.preventDefault();
          setDropping(true);
        }
      },
      onDragLeave: () => setDropping(false),
      onDrop: (e) => {
        setDropping(false);
        const fs = [...(e.dataTransfer?.files ?? [])];
        if (fs.length > 0) {
          e.preventDefault();
          void add(fs);
        }
      },
    },
  };
}

/** 입력칸 아래 작은 미리보기(올리는 중이면 흐리게). 없으면 비어 있다(`.attbar:empty` 는 숨는다). */
export function AttachBar({ id, atts, style }: { readonly id: string; readonly atts: Attachments; readonly style?: CSSProperties }) {
  return (
    <div className="attbar" id={id} style={style}>
      {atts.list.map((a) => (
        <span key={a.key} className={`att ${a.name === null ? 'up' : ''}`} title={`${a.label}${a.name === null ? ' — 올리는 중' : ''}`}>
          <img src={a.url} alt="" />
          <button type="button" className="x" title="빼기" onClick={() => atts.remove(a.key)}>
            ×
          </button>
        </span>
      ))}
    </div>
  );
}

/** 이미지 첨부 버튼의 그림 */
export function ImageIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <circle cx="8.5" cy="8.5" r="1.5" />
      <path d="M21 15l-5-5L5 21" />
    </svg>
  );
}
