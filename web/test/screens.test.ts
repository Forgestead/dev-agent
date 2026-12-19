import { SCREENS } from '@api/screens.ts';
import { describe, expect, test } from 'bun:test';

import { SCREEN_VIEWS, SUBTITLES } from '../src/shell/screen-views.tsx';
import { TAB_ICONS } from '../src/ui/icons.tsx';

describe('화면 목록', () => {
  test('서버가 아는 화면(SCREENS)마다 내용·상단바 작은 글·탭 아이콘이 있고, 그 밖의 것은 없다', () => {
    const ids = SCREENS.map((s) => s.id).sort();
    expect(Object.keys(SCREEN_VIEWS).sort()).toEqual(ids);
    expect(Object.keys(SUBTITLES).sort()).toEqual(ids);
    expect(Object.keys(TAB_ICONS).sort()).toEqual(ids);
  });
});
