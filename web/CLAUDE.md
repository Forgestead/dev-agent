# 화면 앱 (`web/`) 작업 지침

이 파일은 `web/` 아래 코드를 쓰거나 고치거나 리뷰할 때 지킨다. 화면 구조와 동작 규칙은 `.claude/rules/web.md` 에
있고, 이 파일은 프론트엔드 전용 스킬을 언제 쓰는지만 정한다.

## 확인 명령

`web/` 에서 실행한다.

```bash
bun run typecheck
bun test
bun test test/<파일>.test.ts
bun run lint
bun run build
```

- 화면 앱을 고쳤으면 끝내기 전에 `bun run typecheck`, `bun test`, `bun run lint` 를 돌린다. 포맷은 `bun run format` 이 고친다.
- `bun run build` 결과는 `server/static/app` 에 쓰인다. 화면을 브라우저로 확인할 때만 돌린다.

## 프론트엔드 스킬

스킬은 `web/.claude/skills/` 에 있다. 경로는 이 디렉터리 기준이다.

| 스킬                  | 경로                                                          | 쓰는 때                                 |
|-----------------------|---------------------------------------------------------------|-----------------------------------------|
| `agentic-coding`      | `.claude/skills/agentic-coding/SKILL.md`                      | 코딩 일을 맡아 시작하고 넘길 때         |
| `review-react`        | `.claude/skills/review-react/SKILL.md`                        | React 컴포넌트, hook, 상태 코드를 쓸 때 |
| Frontend Fundamentals | `.claude/skills/frontend-fundamentals/skills/<원칙>/SKILL.md` | 변경을 리뷰할 때                        |

- Frontend Fundamentals 의 원칙 스킬은 `cohesion`, `coupling`, `predictability`, `readability` 넷이다.
  플러그인 구조라 스킬 목록에 자동으로 뜨지 않으므로 위 경로의 `SKILL.md` 를 직접 읽는다.
- `review-react` 의 규칙 본문은 `.claude/skills/review-react/rules/<규칙>.md` 에 있다. 지적할 때 그 파일을 읽고
  규칙 이름을 근거로 단다.

## 리뷰 순서

`web/` 의 변경을 리뷰해 달라는 요청을 받으면 아래 순서로 한다.

1. `git diff -- web/` 로 변경분을 모은다. 커밋된 브랜치면 `git diff main...HEAD -- web/` 를 쓴다.
2. `review-react` 의 `SKILL.md` 를 읽고 React 규칙 위반을 찾는다. CRITICAL 위반은 고치는 쪽으로 보고한다.
3. Frontend Fundamentals 원칙 스킬 넷을 읽고 응집도, 결합도, 예측 가능성, 가독성을 본다.
4. `.claude/skills/frontend-fundamentals/agents/reviewer.md` 의 출력 형식(Critical, Warnings, Suggestions)으로
   `파일:줄` 과 원칙 이름을 붙여 보고한다.

## 이 저장소와 부딪히는 곳

스킬 예시와 이 저장소 방식이 다르면 저장소 방식을 따른다.

- 스타일은 화면 폴더의 CSS 에 `.scr-<id>` 아래로 둔다. 스킬 예시의 인라인 스타일을 따르지 않는다.
- 주기 조회는 `useEvery` (`src/lib/awake.tsx`), API 호출은 `src/lib/api.ts` 의 `api` 로 한다.
- Frontend Fundamentals 의 `domains/` 폴더 배치 제안은 따르지 않는다. 화면은 `src/screens/<화면>/` 에 둔다.
