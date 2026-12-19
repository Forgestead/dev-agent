import './styles/ui.css';
import './styles/screens.css';

import { screenOf } from '@api/screens.ts';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { WorkspacePop } from './screens/workspace/Pop.tsx';
import { isPopHash } from './screens/workspace/view.ts';
import { shell } from './shell/shell.ts';
import { Shell } from './shell/Shell.tsx';
import { Guard } from './ui/Guard.tsx';
import { installSelectPopup } from './ui/select-popup.ts';
import { Toasts } from './ui/toast.tsx';

/**
 * 화면 앱 진입점. 공통 디자인 시스템은 `styles/ui.css`, 화면 공통 스타일은 `styles/screens.css`.
 */

/**
 * 작업 공간의 별도 파일 창(`/workspace#w=<id>&pop=1` — 「별도 창으로 떼기」)인가. 이 창은 셸 없이 파일 패널만 그린다:
 * 상단바·탭·알림함·다른 화면의 주기 조회가 없다(`screens/workspace/Pop.tsx`).
 */
function workspacePop(): boolean {
  return screenOf(location.pathname)?.id === 'workspace' && isPopHash(location.hash);
}

installSelectPopup();
const root = document.getElementById('root');
if (root !== null) {
  if (workspacePop()) {
    createRoot(root).render(
      <StrictMode>
        <Guard name="파일 창">
          <WorkspacePop hash={location.hash} />
        </Guard>
        <Toasts />
      </StrictMode>,
    );
  } else {
    createRoot(root).render(
      <StrictMode>
        <Shell />
      </StrictMode>,
    );
    shell.start();
  }
}
