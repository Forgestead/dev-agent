import type { PrReviewFindingView } from '../api/agent.ts';
import type { IssueConfig } from '../config/issue.ts';
import type { Issue } from './github-client.ts';
import type { IssueSession } from './session.ts';
import { abbreviate, commitTypeFor } from './texts.ts';

/**
 * 이슈 에이전트 프롬프트: 시스템 프롬프트(참고 저장소 안내 포함), 분석 요청, 수정 요청.
 *
 * 출력 틀의 절 제목(`## 작업 유형`·`## 변경 요약`·`## 커밋 메시지`·`## 반박` …)은 계약이다 — `texts.ts` 의 해석 함수와
 * 에이전트 화면의 강조 규칙이 이 제목을 본다. 바꾸면 둘 다 함께 고친다.
 */
export class IssuePrompts {
  readonly #issue: Pick<IssueConfig, 'testHint'>;
  readonly #referenceNote: (sessionId: number) => string;

  constructor(issue: Pick<IssueConfig, 'testHint'>, referenceNote: (sessionId: number) => string) {
    this.#issue = issue;
    this.#referenceNote = referenceNote;
  }

  systemPrompt(s: Pick<IssueSession, 'id' | 'projectPath' | 'baseBranch' | 'defaultBranch'>): string {
    return (
      `당신은 GitHub 저장소 '${s.projectPath}' 의 이슈를 처리하는 시니어 개발자입니다. ` +
      `현재 작업 디렉터리는 이 저장소의 origin/${s.baseBranch ?? s.defaultBranch} 기준 작업트리입니다. ` +
      '한국어로 답하되 코드 식별자/파일명은 원문을 유지하세요. 출력은 사내 메신저로 그대로 전달되므로 ' +
      "간결하게 쓰고 마크다운 표는 쓰지 마세요(헤더는 '## ' 만 사용). " +
      '저장소의 기존 코드 컨벤션을 따르고, 이슈 범위를 벗어난 리팩터링은 하지 마세요.' +
      this.#referenceNote(s.id)
    );
  }

  analyzePrompt(issue: Issue, notes: readonly string[]): string {
    let out =
      '아래 GitHub 이슈를 이 저장소에서 확인하고 수정 설계안을 작성하세요. 이 단계에서는 코드를 수정하지 마세요(읽기 전용).\n' +
      '저장소 루트의 CLAUDE.md / README / 컨벤션 문서가 있으면 먼저 읽고 그 규칙을 따르세요.\n\n' +
      `--- 이슈 #${issue.iid} ---\n` +
      `제목: ${issue.title}\n` +
      `작성자: ${issue.author}  라벨: [${issue.labels.join(', ')}]\n` +
      `URL: ${issue.webUrl}\n` +
      `본문:\n${issue.description.trim() === '' ? '(없음)' : issue.description}\n`;
    if (notes.length > 0) {
      out += '\n--- 이슈 코멘트 ---\n';
      for (const note of notes) {
        out += `- ${abbreviate(note, 800)}\n`;
      }
    }
    return out + ANALYZE_FORMAT;
  }

  fixPrompt(s: Pick<IssueSession, 'workType' | 'issueNumber'>): string {
    const hint = this.#issue.testHint;
    return (
      "설계안이 승인되었습니다. 방금 정리한 '## 수정 설계' 대로 코드를 수정하세요.\n" +
      "- 설계에 없는 변경은 하지 마세요. 필요하면 최소한으로 하고 '## 변경 요약'에 사유를 적으세요.\n" +
      `- 검증: ${hint.trim() === '' ? '가능한 범위에서 빌드/테스트를 실행하세요' : hint}` +
      ' (허용된 명령만 실행됩니다. 실행이 거부되거나 불가하면 그 사실과 이유를 적으세요)\n' +
      '- git 으로 커밋/브랜치/푸시를 하지 마세요. 커밋은 봇이 처리합니다.\n' +
      '- 임시 파일/디버그 출력은 남기지 마세요.\n\n' +
      '완료 후 다음 형식으로만 출력하세요(전체 1500자 이내):\n' +
      '## 변경 요약\n(파일별 한 줄)\n' +
      '## 검증 결과\n(실행한 검사·테스트·프리뷰 확인 내용과 결과. 화면을 고쳤으면 스크린샷 파일명을 함께)\n' +
      '## 커밋 메시지\n(사내 커밋 컨벤션: 첫 줄은 `feat|fix|docs|style|refactor|test|chore: 제목`(50자 이내, 이 작업은 ' +
      `${commitTypeFor(s.workType)} 권장), 빈 줄, 본문 2~5줄. 마지막 줄에 'Resolves #${s.issueNumber}')`
    );
  }

  /** CI 실패 수정(PR_FIXING, 같은 수정 세션을 잇는다). `failure` 는 `ci.ts` 의 `ciFailureText`(실패한 체크·검사 명령·로그 끝). */
  ciFixPrompt(
    s: Pick<IssueSession, 'prNumber' | 'branchName' | 'baseBranch' | 'defaultBranch'>,
    failure: string,
    round: number,
    max: number,
  ): string {
    return (
      `PR #${s.prNumber}(${s.branchName} → ${s.baseBranch ?? s.defaultBranch})의 CI 가 실패했습니다. 자동 수정 ${round}/${max}회차입니다.\n` +
      '아래 실패 내역을 보고 원인을 찾아 고치세요.\n' +
      '- 이 PR 이 바꾼 파일에 걸린 검사(린트·형식·머리글 같은 정책)는 그 파일이 원래부터 어기고 있었더라도 이번 변경에 걸린 것입니다 — 로그가 요구하는 대로 그 파일을 고치세요.\n' +
      '- 실패가 이번 변경과 무관하거나(원래 깨져 있던 테스트·시간에 따라 흔들리는 테스트·CI 환경 문제) 코드로 고칠 수 없으면 코드를 바꾸지 말고 `## 반박` 절에 근거를 적으세요.\n' +
      '- 테스트를 지우거나 건너뛰게 해서 통과시키지 마세요.\n' +
      '- git 으로 커밋/브랜치/푸시를 하지 마세요. 커밋은 봇이 처리합니다.\n\n' +
      `${failure.trim() === '' ? '(실패 내역을 읽지 못했습니다 — 작업트리에서 빌드·테스트를 돌려 원인을 찾으세요)' : failure.trim()}\n\n` +
      PR_FIX_FORMAT
    );
  }

  /**
   * 리뷰 지적 수정(PR_FIXING, 같은 수정 세션을 잇는다 — 3.6.0). 이 PR 이 바꾼 범위의 important 만 「고칠 지적」이고,
   * 범위 안의 nit·pre_existing 은 참고로 싣는다. 범위 밖 지적은 싣지 않는다. 지적 글은 리뷰 세션이 쓴 것이라 길이를 자른다.
   * 맞춤 규칙 차례의 지적(`source: 'rules'`)이 고칠 지적에 있으면 그 규칙 본문(`rules` — 플랫폼에 등록한 PR 리뷰 규칙 스킬)을 함께 싣는다:
   * 규칙은 저장소에 없어서, 지적만 받은 수정 세션은 「저장소에 그런 규칙이 없다」며 반박하고 고치지 않았다(issue:smoke --rule 실측).
   */
  reviewFixPrompt(
    s: Pick<IssueSession, 'prNumber' | 'branchName' | 'baseBranch' | 'defaultBranch'>,
    findings: readonly PrReviewFindingView[],
    round: number,
    max: number,
    rules: string | null = null,
  ): string {
    const inRange = findings.filter((f) => f.inRange);
    const must = inRange.filter((f) => f.severity === 'important');
    const notes = inRange.filter((f) => f.severity !== 'important');
    const ruleText = (rules ?? '').trim();
    const byRule = ruleText !== '' && must.some((f) => f.source === 'rules');
    const line = (f: PrReviewFindingView): string =>
      `- ${byRule && f.source === 'rules' ? '[리뷰 규칙] ' : ''}${f.file}${f.line === null ? '' : `:${f.line}`} — ${oneLine(f.summary, 600)}` +
      (f.scenario === null || f.scenario.trim() === '' ? '' : ` — 실패하는 경우: ${oneLine(f.scenario, 400)}`);
    return (
      `PR #${s.prNumber}(${s.branchName} → ${s.baseBranch ?? s.defaultBranch})을 리뷰한 결과 고쳐야 할 지적이 있습니다. 자동 수정 ${round}/${max}회차입니다.\n` +
      '아래 「고칠 지적」을 하나씩 코드에서 확인하고, 맞으면 고치세요.\n' +
      '- 지적이 틀렸거나 의도된 동작이면 코드를 바꾸지 말고 `## 반박` 절에 지적마다 근거(파일:줄)를 적으세요.\n' +
      '- 지적과 무관한 리팩터링은 하지 마세요. 테스트를 지우거나 건너뛰게 하지 마세요.\n' +
      (byRule
        ? '- 「[리뷰 규칙]」 지적은 아래 「이 프로젝트의 PR 리뷰 규칙」에 비춘 것입니다. 이 규칙은 플랫폼에 등록된 것이라 저장소에는 없습니다 — 저장소에서 찾을 수 없다는 것은 반박 근거가 아닙니다. 규칙에 맞게 고치고, 지적이 규칙을 잘못 읽었을 때만 반박하세요.\n'
        : '') +
      '- git 으로 커밋/브랜치/푸시를 하지 마세요. 커밋은 봇이 처리합니다.\n\n' +
      (byRule ? `--- 이 프로젝트의 PR 리뷰 규칙 ---\n${ruleText}\n\n` : '') +
      `--- 고칠 지적(${must.length}건) ---\n${must.map(line).join('\n')}\n` +
      (notes.length === 0 ? '' : `\n--- 참고(고치지 않아도 됩니다) ---\n${notes.map(line).join('\n')}\n`) +
      `\n${PR_FIX_FORMAT}`
    );
  }

  /** 병합 대기에서 사람이 준 피드백(PR_FIXING). */
  prFeedbackPrompt(s: Pick<IssueSession, 'prNumber' | 'branchName'>, feedback: string): string {
    return (
      `PR #${s.prNumber}(${s.branchName})에 대한 사용자 피드백입니다. 반영해 코드를 고치세요.\n\n사용자 피드백:\n${feedback}\n\n` +
      '- 피드백이 질문이거나 고칠 것이 없으면 코드를 바꾸지 말고 `## 반박` 절에 답·근거를 적으세요.\n' +
      '- git 으로 커밋/브랜치/푸시를 하지 마세요. 커밋은 봇이 처리합니다.\n\n' +
      PR_FIX_FORMAT
    );
  }

  /** 이어 쓸 수정 세션이 없을 때(세션 기록이 지워짐) 새 세션에 주는 PR 맥락. 뒤에 본 요청(CI 실패·피드백)을 붙인다. */
  prFreshPrompt(
    s: Pick<IssueSession, 'issueNumber' | 'issueTitle' | 'prNumber' | 'branchName' | 'baseBranch' | 'defaultBranch'>,
    rangeDiff: string,
  ): string {
    return (
      `이 작업트리는 이슈 #${s.issueNumber}「${s.issueTitle}」을 고친 PR #${s.prNumber}(${s.branchName} → ${s.baseBranch ?? s.defaultBranch})의 브랜치입니다. ` +
      '앞의 수정 세션을 이어 쓸 수 없어 새 세션으로 시작합니다. 아래는 지금까지 PR 에 올린 변경입니다(생략될 수 있음).\n\n' +
      `--- PR 변경(기준 브랜치와의 차이) ---\n${rangeDiff}\n--- 끝 ---\n`
    );
  }

  /** PR 수정 뒤 봇 검사가 실패했을 때 같은 세션에 한 번 더. */
  prChecksPrompt(report: string): string {
    return `방금 고친 코드로 봇 검사를 돌렸더니 실패했습니다. 아래 결과를 보고 고치세요.\n\n${report}\n\n- git 으로 커밋/브랜치/푸시를 하지 마세요.\n\n${PR_FIX_FORMAT}`;
  }
}

/** 여러 줄 글을 한 줄로(공백으로 잇고 `max` 자에서 자른다) — 목록 한 줄에 싣는다. */
function oneLine(text: string, max: number): string {
  return abbreviate(text.replace(/\s+/g, ' ').trim(), max);
}

/** PR 수정의 출력 틀. `## 반박` 은 `texts.ts` 의 `rebuttalOf` 가 읽는다(계약). 커밋 메시지는 봇이 정하므로 묻지 않는다. */
const PR_FIX_FORMAT =
  '완료 후 다음 형식으로만 출력하세요(전체 1000자 이내):\n' +
  '## 변경 요약\n(파일별 한 줄. 바꾸지 않았으면 「없음」)\n' +
  '## 검증 결과\n(실행한 검사·테스트와 결과)\n' +
  '## 반박\n(코드를 바꾸지 않은 까닭·질문의 답. 바꿨으면 「없음」)';

const ANALYZE_FORMAT = `
--- 출력 형식 (이 형식 그대로, 전체 2000자 이내) ---
## 작업 유형
(feature | fix | refactor | doc | hotfix 중 하나만 첫 단어로, 뒤에 한 줄 이유. 컨벤션: 브랜치 {유형}/{이슈번호},
 보통 작업은 프로젝트의 개발 브랜치에서 분기해 개발 브랜치로 PR, hotfix 만 배포 브랜치에서 분기해 배포 브랜치로 PR. hotfix 는 운영 장애로 즉시 배포가 필요한 경우에만)
## 원인
(재현 경로와 근본 원인. 관련 파일:라인 명시)
## 수정 설계
(변경할 파일과 내용을 번호 목록으로. 대안이 있으면 추천안을 먼저)
## 영향/위험
(영향 범위, 하위호환, 데이터/설정 변경 여부)
## 검증 방법
(실행할 테스트/확인 절차)
## 확인 필요
(불명확해 사용자에게 물어볼 점. 없으면 "없음")
`;
