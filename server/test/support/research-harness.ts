import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { issueConfig } from '../../src/config/issue.ts';
import { type ResearchConfig, researchConfig } from '../../src/config/research.ts';
import { type AppDatabase, openMemoryDatabase } from '../../src/db/open.ts';
import { IssueEventBus } from '../../src/issue/event-bus.ts';
import { IssueProjects } from '../../src/issue/projects.ts';
import { IssueSessionStore } from '../../src/issue/session-store.ts';
import { Notifications } from '../../src/notify/notifications.ts';
import { ResearchAttachments } from '../../src/research/attachments.ts';
import { eventId, type ResearchJob } from '../../src/research/job.ts';
import { ResearchJobStore } from '../../src/research/job-store.ts';
import { ResearchService } from '../../src/research/service.ts';
import type { AgentModels } from '../../src/setting/agent-settings.ts';
import { Settings } from '../../src/setting/settings.ts';
import { FakeAgent, FakeGit, FakeGitHub } from './issue-harness.ts';

/**
 * 질의 서비스를 가짜 GitHub·git·에이전트 위에서 돌리는 시험 틀.
 * 질의 저장소·이벤트 버스·알림함·대상 프로젝트·첨부 보관은 진짜(메모리 DB·임시 폴더)다.
 */

export const DOC =
  '# Batch job 목록\n## 요약\n- **총 3개** job\n## 내용\n| 이름 | 주기 |\n|---|---|\n| a | 1h |\n## 근거\n- src/Jobs.java\n## 미확인·주의\n없음';
export const PASS = '## 판정\nPASS\n## 확인한 항목\n| 주장 | 확인 방법 | 결과 |\n|---|---|---|\n| 3개 | Grep | 일치 |\n## 문제\n없음';
export const FAIL =
  '## 판정\nFAIL\n## 확인한 항목\n| 주장 | 확인 방법 | 결과 |\n|---|---|---|\n| 3개 | Grep | 불일치 |\n## 문제\n- job 은 4개다(Jobs.java:40 의 d 가 빠졌다)';

/** PNG 앞머리가 붙은 작은 파일. */
export function png(size = 32): Uint8Array {
  const data = new Uint8Array(size);
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return data;
}

export interface ResearchHarnessOptions {
  /** `RESEARCH_*`·`ISSUE_*` 환경 값을 덮어쓴다. */
  env?: Record<string, string>;
  /** 대상 프로젝트(기본 `acme/batch`). */
  projects?: string[];
  /** 메신저 알림 유형이 켜져 있는가(기본 켜짐). */
  channelOn?: boolean;
}

export interface ResearchHarness {
  service: ResearchService;
  database: AppDatabase;
  config: ResearchConfig;
  github: FakeGitHub;
  git: FakeGit;
  agent: FakeAgent;
  jobs: ResearchJobStore;
  events: IssueEventBus;
  notifications: Notifications;
  attachments: ResearchAttachments;
  /** 첨부 보관 폴더. */
  attachRoot: string;
  models: AgentModels;
  /** 메신저로 나간 글. */
  sent: string[];
  usage: { limited: boolean; untilText: string | null };
  clock: { now: number };
  /** 질의 한 건(없으면 오류). */
  job(id: number): ResearchJob;
  /** 질의의 이벤트 글(`종류 글`). */
  log(jobId: number): string[];
  /** 대기열이 다 돌 때까지 기다린다. */
  settle(): Promise<void>;
  close(): void;
}

export function researchHarness(options: ResearchHarnessOptions = {}): ResearchHarness {
  const env: Record<string, string> = {
    ISSUE_ENABLED: 'true',
    ISSUE_PROJECTS: (options.projects ?? ['acme/batch']).join(','),
    RESEARCH_VERIFY: 'false',
    ...options.env,
  };
  const read = (key: string) => env[key];
  const issue = issueConfig(read);
  const config = researchConfig(read);
  const database: AppDatabase = openMemoryDatabase();
  const root = mkdtempSync(join(tmpdir(), 'research-harness-'));
  const clock = { now: Date.UTC(2026, 10, 16, 0, 0, 0) };
  const now = () => (clock.now += 1000);

  const github = new FakeGitHub();
  for (const path of options.projects ?? ['acme/batch']) {
    github.add(path, [], { defaultBranch: 'main' });
  }
  const git = new FakeGit(root);
  const agent = new FakeAgent();
  const settings = new Settings(database.db);
  const sessions = new IssueSessionStore(database.db, now);
  const events = new IssueEventBus(database.db, now);
  const notifications = new Notifications(database.db, now);
  const projects = new IssueProjects(issue, github, settings, sessions, now);
  const jobs = new ResearchJobStore(database.db, now);
  const attachRoot = join(root, 'research-attach');
  const attachments = new ResearchAttachments(attachRoot, () => clock.now);
  const models: AgentModels = {
    designModel: 'opus',
    designEffort: 'high',
    devModel: 'sonnet',
    devEffort: 'medium',
    verifyModel: 'haiku',
    verifyEffort: 'low',
    reviewModel: 'haiku',
    reviewEffort: 'low',
  };
  const usage = { limited: false, untilText: null as string | null };
  const sent: string[] = [];
  let ids = 0;
  const service = new ResearchService({
    config,
    issue,
    port: 8777,
    jobs,
    agent,
    git,
    github,
    projects,
    events,
    models: () => models,
    usage: { isLimited: () => usage.limited, limitUntilText: () => usage.untilText },
    notifications,
    attachments,
    channel: { enabled: () => options.channelOn ?? true, send: (text) => void sent.push(text) },
    newId: () => `sid-${++ids}`,
    now,
  });

  return {
    service,
    database,
    config,
    github,
    git,
    agent,
    jobs,
    events,
    notifications,
    attachments,
    attachRoot,
    models,
    sent,
    usage,
    clock,
    job(id) {
      const found = jobs.find(id);
      if (found === null) {
        throw new Error(`질의 #${id} 가 없다`);
      }
      return found;
    },
    log(jobId) {
      return events.events(eventId(jobId), 0, 1000).map((e) => `${e.kind} ${e.message}`);
    },
    async settle() {
      // 실행이 끝나며 다음 실행을 걸 수 있으므로 줄이 더 늘지 않을 때까지 기다린다
      for (let i = 0; i < 5; i++) {
        await service.idle();
        await new Promise((r) => setTimeout(r, 0));
      }
      await service.idle();
    },
    close() {
      database.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
