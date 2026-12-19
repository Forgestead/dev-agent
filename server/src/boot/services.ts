import { resolve } from 'node:path';

import { peerRoutes } from '@forgestead/agent-core/http/peer-routes.ts';
import { log } from '@forgestead/agent-core/log.ts';
import { supervised } from '@forgestead/agent-core/platform/run-mode.ts';
import type { RunningProgram } from '@forgestead/agent-core/platform/running-build.ts';
import type { Hono } from 'hono';

import { ClaudeSdkAgent } from '../agent/claude/sdk-agent.ts';
import { issueChannel, researchChannel, systemSender, workspaceChannel } from '../command/channels.ts';
import { ChoiceRouter } from '../command/choice-router.ts';
import { CommandRouter, MessengerMenus } from '../command/command-router.ts';
import { MessengerReceiver } from '../command/receiver.ts';
import type { AppConfig } from '../config/config.ts';
import { devSelf } from '../config/peers.ts';
import type { AppDatabase } from '../db/open.ts';
import { agentSettingsRoutes } from '../http/agent-settings-routes.ts';
import { bundleRoutes } from '../http/bundle-routes.ts';
import { doctorRoutes } from '../http/doctor-routes.ts';
import { issueRoutes } from '../http/issue-routes.ts';
import { issueSettingsRoutes } from '../http/issue-settings-routes.ts';
import { maintainRoutes } from '../http/maintain-routes.ts';
import { mcpRoutes } from '../http/mcp-routes.ts';
import { messengerRoutes } from '../http/messenger-routes.ts';
import { notificationRoutes } from '../http/notification-routes.ts';
import { platformRoutes } from '../http/platform-routes.ts';
import { researchRoutes } from '../http/research-routes.ts';
import { routineRoutes } from '../http/routine-routes.ts';
import { skillRoutes } from '../http/skill-routes.ts';
import { usageRoutes } from '../http/usage-routes.ts';
import { workspaceRoutes } from '../http/workspace-routes.ts';
import { IssueAgentService } from '../issue/agent-service.ts';
import { issueAutomation, mergePolicyLog, prReviewWanted } from '../issue/automation.ts';
import { IssueEventBus } from '../issue/event-bus.ts';
import { GitRunner } from '../issue/git-runner.ts';
import { GitHubClient } from '../issue/github-client.ts';
import { IssueNotifier } from '../issue/notifier.ts';
import { IssueProjects } from '../issue/projects.ts';
import { IssuePrompts } from '../issue/prompts.ts';
import { IssueReferences } from '../issue/references.ts';
import { PrReviewStore } from '../issue/review-store.ts';
import { IssueScheduler } from '../issue/scheduler.ts';
import { IssueSessionStore } from '../issue/session-store.ts';
import { automationStats } from '../issue/stats.ts';
import { VerifyService } from '../issue/verify.ts';
import { locateRepo, MaintainService } from '../maintain/service.ts';
import { MaintainStore } from '../maintain/store.ts';
import { McpService } from '../mcp/mcp-service.ts';
import { McpServerStore } from '../mcp/mcp-store.ts';
import { ChoiceRegistry } from '../messenger/choices.ts';
import { MessengerService } from '../messenger/messenger-service.ts';
import { type MessengerPort, NO_MESSENGER_PORT } from '../messenger/port.ts';
import { TelegramMessenger } from '../messenger/telegram/adapter.ts';
import { Notifications } from '../notify/notifications.ts';
import { AlertService } from '../ops/alerts.ts';
import { blockedReadRoots, Doctor, readScopeOverlaps, type WorkPlace } from '../ops/doctor.ts';
import { ResearchAttachments } from '../research/attachments.ts';
import { ResearchJobStore } from '../research/job-store.ts';
import { ResearchScheduler } from '../research/scheduler.ts';
import { ResearchService } from '../research/service.ts';
import { RoutineService } from '../routine/routine-service.ts';
import { RoutineStore } from '../routine/routine-store.ts';
import { agentSettings } from '../setting/agent-settings.ts';
import { Settings } from '../setting/settings.ts';
import { appliesTo } from '../skill/skill.ts';
import { SkillService } from '../skill/skill-service.ts';
import { SkillStore } from '../skill/skill-store.ts';
import type { StatusSources } from '../system/status.ts';
import { UsageLog } from '../usage/usage-log.ts';
import { UsageService } from '../usage/usage-service.ts';
import { WorkspaceApprovals } from '../workspace/approvals.ts';
import { WorkspaceCheckpoints } from '../workspace/checkpoints.ts';
import { WorkspaceService } from '../workspace/service.ts';
import { WorkspaceStore } from '../workspace/store.ts';

/** 기동 때 한 번 조립하는 기능 모듈 묶음. */
export interface Services {
  /** `createHandler` 에 넘길 라우트. */
  readonly routes: readonly ((app: Hono) => void)[];
  readonly status: StatusSources;
  /**
   * 기동 정리(작업 중이던 세션 닫기)와 주기 작업 시작. `messenger: false` 면 메신저를 받지도(수신 루프) 보내지도(시작 알림) 않는다 —
   * `--check` 가 운영 중인 봇과 같은 토큰으로 getUpdates 를 불러 다투거나 글을 읽음 처리하지 않게.
   */
  start(options?: { readonly messenger?: boolean }): Promise<void>;
  /** 주기 작업과 메신저 수신을 멈춘다(돌고 있는 세션은 건드리지 않는다). 수신 루프가 끝나기를 기다린다 — 그 뒤에 DB 를 닫는다. */
  stop(): Promise<void>;
}

/** 조립할 때 밖에서 넘기는 것. */
export interface ServicesOptions {
  /** 프로세스 시작 직후 `main.ts` 가 만든 이 프로그램(「재시작 적용」 판정). 없으면 플랫폼 관리가 만들 때 만든다(시험·스모크). */
  readonly program?: RunningProgram;
}

/**
 * 기능 모듈을 조립한다. **어댑터(`agent/claude/*`)를 고르는 곳은 여기뿐이다** — 기능 코드는 포트(`CodingAgent`)만 안다.
 * `config.port` 는 실제로 연 포트여야 한다(세션 환경·알림 글의 화면 주소에 쓴다).
 */
export function createServices(config: AppConfig, database: AppDatabase, options: ServicesOptions = {}): Services {
  const db = database.db;
  const settings = new Settings(db);
  const usage = new UsageLog(db);
  // 사용량 화면(/api/usage): 집계·구독 사용률·한도 용량 학습. 한도에 걸리면 용량을 배우므로 첫 실행 전에 만든다
  const usageService = new UsageService({ config: config.usage, log: usage, settings });
  const notifications = new Notifications(db);
  // 메신저: 어댑터를 고르는 곳은 여기뿐이다(PLATFORM_MESSENGER). 기능 코드는 메신저 서비스와 채널만 안다
  const messengerPort: MessengerPort =
    config.platform.messenger === 'telegram' ? new TelegramMessenger(config.telegram) : NO_MESSENGER_PORT;
  const messenger = new MessengerService(messengerPort, settings);
  const choices = new ChoiceRegistry();
  const alerts = new AlertService(notifications, { sendSelf: systemSender(messenger) });
  const agentConfig = agentSettings(settings, config.agent);
  // 플랫폼 스킬: 엔진이 실행마다 단계에 맞는 안내를 시스템 프롬프트에 붙인다. 긴 본문은 작업 디렉터리 아래 skills/ 의 파일로
  const skillsDir = resolve(config.home, config.issue.workDir, 'skills');
  const skills = new SkillService(new SkillStore(db), settings, skillsDir);
  // 사용자 정의 MCP 서버: 엔진이 실행마다 고른 서버(작업 공간) 또는 사용 중인 서버 전부(그 밖)를 싣는다
  const mcp = new McpService(new McpServerStore(db), config.mcp);
  const agent = new ClaudeSdkAgent({
    config: config.agent,
    settings: agentConfig,
    usage,
    port: config.port,
    skillNote: (stage, extra) => skills.promptNote(stage, extra),
    mcpFor: (picked) => mcp.forSession(picked),
    // 세션의 읽기 범위(3.8.2): 스킬 파일은 작업 폴더 밖이어도 읽게 열고, 플랫폼 알림 폴더(토큰)는 모든 세션이 못 읽게 막는다
    skillsDir,
    runDir: config.peers.runDir,
  });

  // ── 이슈 에이전트
  const github = new GitHubClient(config.github);
  // 작업 디렉터리는 홈 기준(실행한 폴더가 아니라) — `--check` 처럼 홈이 다른 폴더여도 그 안에 만든다
  const git = new GitRunner({ workDir: resolve(config.home, config.issue.workDir), issue: config.issue, github: config.github });
  const sessions = new IssueSessionStore(db);
  // PR 리뷰 기록(pr_review): 리뷰 회차마다 한 행 — 세션 상세의 리뷰 절, 「이미 리뷰한 head」 판정
  const reviews = new PrReviewStore(db);
  const events = new IssueEventBus(db);
  const projects = new IssueProjects(config.issue, github, settings, sessions);
  const refs = new IssueReferences({ github, git, events, projects });
  const prompts = new IssuePrompts(config.issue, (id) => refs.referenceNote(id));
  const notifier = new IssueNotifier({ issue: config.issue, notifications, alerts, usage, channel: issueChannel(messenger, choices) });
  // 설정 → 이슈 자동화(PR 전 두 확인의 자동 통과, PR 뒤 자동화, PR 리뷰 수준)
  const automation = issueAutomation(settings);
  // 자동 병합 관문을 약하게 만든 변경(모드 → 켬·숫자 올림·위험 경로 뺌·재개·프로젝트의 브랜치/검사 명령/배포 자동 병합):
  // 정책 시각을 올리고 알림함·메신저(시스템 알림)로 알린다. 프로젝트 설정은 어디서 바뀌든(화면·명령·구성 묶음·자동 감지) 여기로 온다
  const mergePolicy = mergePolicyLog({ automation, notifications, sendSelf: systemSender(messenger) });
  projects.setOnPolicyChange((changes, via) => mergePolicy.projectsChanged(changes, via));
  // PR 리뷰 규칙 스킬을 고치거나 지우면(화면·구성 묶음) 리뷰가 덜 짚을 수 있다 — 같은 기록으로
  skills.setOnReviewRulesChange((what) => mergePolicy.weakened(what, '/settings#s=skills'));
  agentConfig.setOnReviewWeakened((what) => mergePolicy.weakened(what, '/settings#s=agent'));
  // PR 리뷰가 실제로 도는가: 이슈 에이전트를 켰고(ISSUE_ENABLED) PR 을 만들고(ISSUE_CREATE_PR) PR 뒤 자동화를 켰고 리뷰 수준이 off 가 아니다
  // — 설치 점검의 리뷰 항목이 읽는다
  const reviewWanted = (): boolean => prReviewWanted(config.issue, automation);
  // 검사 명령: 설정 → 대상 프로젝트의 「검사 명령」이 `.env` 의 ISSUE_VERIFY_COMMANDS 보다 먼저
  const verifier = new VerifyService(config.issue.verify, { projectCommand: (p) => projects.verifyCommand(p) });
  const issues = new IssueAgentService({
    config: config.issue,
    port: config.port,
    github,
    git,
    agent,
    sessions,
    reviews,
    events,
    verifier,
    refs,
    projects,
    notifier,
    prompts,
    usage,
    models: () => agentConfig.models(),
    alerts,
    automation,
    // PR 리뷰의 맞춤 규칙(스킬 단계 `review` 를 고른 스킬의 본문)
    reviewRules: () => skills.reviewRules(),
  });
  const issueScheduler = new IssueScheduler(issues, config.issue);

  // ── 질의·루틴: 이슈 에이전트의 GitHub 연결·저장소 준비·이벤트 버스를 함께 쓴다
  const research = new ResearchService({
    config: config.research,
    issue: config.issue,
    port: config.port,
    jobs: new ResearchJobStore(db),
    agent,
    git,
    github,
    projects,
    events,
    models: () => agentConfig.models(),
    usage,
    notifications,
    // 첨부는 작업 디렉터리 아래(저장소 밖)
    attachments: new ResearchAttachments(resolve(config.home, config.issue.workDir, 'research-attach')),
    channel: researchChannel(messenger),
  });
  const routines = new RoutineService(new RoutineStore(db), research, notifications);
  const researchScheduler = new ResearchScheduler(research, routines);

  // ── 작업 공간: 사용자가 등록한 폴더에서 바로 일한다(저장소·GitHub 불필요). 이벤트 버스만 함께 쓴다.
  const workspaceStore = new WorkspaceStore(db);
  const workspaces = new WorkspaceService({
    config: config.workspace,
    port: config.port,
    store: workspaceStore,
    agent,
    events,
    notifications,
    approvals: new WorkspaceApprovals(),
    // 되돌리기 지점(폴더 사본)은 작업 디렉터리 아래(저장소 밖)
    checkpoints: new WorkspaceCheckpoints(resolve(config.home, config.issue.workDir, 'workspace-ckpt')),
    models: () => agentConfig.models(),
    usage,
    // 작업 공간마다 고르는 MCP 서버·플랫폼 스킬. auto = 적용 단계가 「작업 공간」이라 모든 작업 공간에 실리는 스킬
    catalog: {
      mcpServers: () => mcp.choices(),
      mcpNames: () => mcp.serverNames(),
      skills: () => skills.list().map((s) => ({ name: s.name, description: s.description, auto: appliesTo(s, 'workspace') })),
    },
    channel: workspaceChannel(messenger),
  });

  // ── 플랫폼 관리: 이 플랫폼의 소스 저장소에서 도는 세션(실행 파일만 받은 설치에서는 꺼진다)
  const maintain = new MaintainService({
    config: config.maintain,
    home: config.home,
    port: config.port,
    store: new MaintainStore(db),
    agent,
    events,
    notifications,
    models: () => agentConfig.models(),
    usage,
    supervised: supervised(config.runMode),
    // 세션이 저장소 밖에서 쓸 수 있는 유일한 자리(스킬 본문 같은 임시 파일)
    scratchDir: resolve(config.home, config.issue.workDir, 'maintain-tmp'),
    ...(options.program === undefined ? {} : { program: options.program }),
  });

  // ── 자기 대화 명령: 첫 단어로 이슈·질문·작업을 나누고, 버튼 눌림·답장 입력은 선택지 라우터로
  const menus = new MessengerMenus(messenger, choices, () => projects.projects());
  const commandRouter = new CommandRouter({ messenger, issues, research, workspaces, menus });
  const choiceRouter = new ChoiceRouter({ messenger, registry: choices, issues, research });
  const receiver = new MessengerReceiver({
    messenger,
    route: (body) => commandRouter.route(body),
    choice: (m) => choiceRouter.handle(m),
    notifications,
  });

  // 세션의 작업 자리가 세션이 읽지 못하는 폴더(~/.forgestead·FORGESTEAD_RUN_DIR) 안이면 세션이 자기 작업 폴더를 못 읽는다 —
  // 기동 때 알리고(아래), 설치 점검의 「세션 읽기 범위」 항목으로도 보인다(3.8.2, PR #46 검수)
  const maintainRepo = locateRepo(config.maintain, config.home).repo;
  const workPlaces = (): WorkPlace[] => [
    { name: '홈', path: config.home },
    { name: '작업 디렉터리', path: resolve(config.home, config.issue.workDir || 'work') },
    ...(maintainRepo === null ? [] : [{ name: '플랫폼 관리 저장소', path: maintainRepo }]),
    ...workspaceStore.workspaces().map((w) => ({ name: `작업 공간 「${w.name}」`, path: w.path })),
  ];
  for (const hit of readScopeOverlaps(workPlaces(), blockedReadRoots(config.peers.runDir))) {
    log.warn(
      `${hit.name}(${hit.path}) 가 Claude 세션이 읽지 못하는 폴더(~/.forgestead 또는 FORGESTEAD_RUN_DIR) 안입니다 — 그 자리의 세션은 작업 폴더를 읽지 못합니다. 그 밖으로 옮기세요.`,
    );
  }

  // ── 설치 점검(/api/system/doctor): 토큰 없음, 60초 캐시. 새 외부 의존(도구·서버)을 더하면 ops/doctor.ts 에 항목을 더한다
  const doctor = new Doctor({
    home: config.home,
    issue: config.issue,
    github: config.github,
    githubClient: github,
    projects: () => projects.projects(),
    // PR 을 만들지 않으면(ISSUE_CREATE_PR=false) PR 뒤 자동화도 돌지 않는다
    prAutomation: () => config.issue.createPr && automation.prAutomation(),
    // 설치 점검의 PR 리뷰 항목: 리뷰를 쓰는 설정일 때만 `/code-review` 를 잰다(아니면 Claude Code 를 띄우지 않는다)
    reviewWanted,
    agent,
    messenger,
    database,
    credentialsFile: config.usage.credentialsFile,
    workPlaces,
    runDir: config.peers.runDir,
  });

  return {
    routes: [
      issueRoutes({ service: issues, events, usage }),
      // 설정 → 대상 프로젝트의 프로젝트 설정 칸·「이슈 자동화」 구획(이슈 에이전트가 꺼져 있어도 저장은 된다)
      issueSettingsRoutes({
        projects,
        automation,
        verify: verifier,
        enabled: config.issue.enabled,
        createPr: config.issue.createPr,
        policy: mergePolicy,
        stats: (days) => automationStats(db, days, new Date()),
      }),
      researchRoutes(research),
      routineRoutes(routines),
      workspaceRoutes(workspaces),
      skillRoutes(skills),
      mcpRoutes(mcp),
      notificationRoutes(notifications),
      doctorRoutes(doctor),
      usageRoutes(usageService),
      // 연동 카드: 포트의 상태·연결 시험(메신저·코딩 에이전트)
      platformRoutes({ messenger, agent, models: () => agentConfig.models() }),
      messengerRoutes(messenger),
      maintainRoutes(maintain),
      agentSettingsRoutes(agentConfig),
      // 구성 묶음: 계정·토큰은 넣지 않는다. MCP 서버는 저장 검증을 그대로 타 비밀 헤더가 든 묶음은 거부된다
      bundleRoutes({ skills, mcp, routines, agent: agentConfig, projects }),
      // 상단바의 플랫폼 전환 메뉴: GET /api/platforms(세 제품의 상태), GET /api/platforms/self(자기 소개 — 꺼 두면 404).
      // 연동 카드의 GET /api/platform 과는 다른 경로다. 알림 파일 쓰기(announcePlatform)는 요청을 받기 시작한 뒤 main.ts 가 한다
      (app) => peerRoutes(app, { self: devSelf(config), opts: config.peers }),
    ],
    status: {
      // 작업 중인 세션 수. 0 이 아니면 재시작을 막는다. 작업 공간은 줄 선 요청도 센다
      busy: () => issues.busySessionIds().length + (research.busy() ? 1 : 0) + workspaces.busy() + (maintain.busy() ? 1 : 0),
      // 첫 실행 길잡이(Java 와 같은 글)
      setup: () => [
        ...(config.issue.enabled ? [] : ['GitHub 연결(이슈 에이전트·질의)']),
        ...(messenger.connected ? [] : ['메신저 연결(선택)']),
      ],
      db: () => 'embedded',
    },
    async start(options = {}) {
      const withMessenger = options.messenger !== false;
      skills.start();
      await issues.start();
      research.start();
      workspaces.start();
      maintain.start();
      issueScheduler.start();
      researchScheduler.start();
      // 자기 대화 수신은 마지막에(기능 모듈이 다 뜬 뒤 명령을 받는다). 메신저가 없으면 시작하지 않는다
      if (withMessenger) {
        receiver.start();
      }
      // 시작 알림: 알림함에 「Dev Agent 시작됨」, 메신저로 「[봇] 시작됨」(시스템 알림을 켰을 때 — Java onReady)
      alerts.ready({ messenger: withMessenger });
    },
    async stop() {
      issueScheduler.stop();
      researchScheduler.stop();
      await receiver.stop();
    },
  };
}
