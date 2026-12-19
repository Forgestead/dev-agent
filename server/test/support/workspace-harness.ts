import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { realPath } from '@forgestead/agent-core/platform/real-path.ts';

import { type WorkspaceConfig, workspaceConfig } from '../../src/config/workspace.ts';
import { type AppDatabase, openMemoryDatabase } from '../../src/db/open.ts';
import { IssueEventBus } from '../../src/issue/event-bus.ts';
import { Notifications } from '../../src/notify/notifications.ts';
import type { AgentModels } from '../../src/setting/agent-settings.ts';
import { WorkspaceApprovals } from '../../src/workspace/approvals.ts';
import { WorkspaceCheckpoints } from '../../src/workspace/checkpoints.ts';
import { type SaveInput, type WorkspaceCatalog, WorkspaceService } from '../../src/workspace/service.ts';
import { WorkspaceStore } from '../../src/workspace/store.ts';
import { eventId, type Workspace, type WorkspaceTurn } from '../../src/workspace/workspace.ts';
import { FakeAgent } from './issue-harness.ts';

/**
 * 작업 공간 서비스를 가짜 에이전트 위에서 돌리는 시험 틀.
 * 저장소(메모리 DB)·이벤트 버스·알림함·확인 대기열·되돌리기 지점·폴더(임시 폴더)는 진짜다.
 */

export interface WorkspaceHarnessOptions {
  /** `WORKSPACE_*` 환경 값을 덮어쓴다. */
  env?: Record<string, string>;
  /** MCP·스킬 선택지(없으면 그 기능을 옮기기 전과 같다). */
  catalog?: WorkspaceCatalog | null;
  /** 메신저 알림 유형이 켜져 있는가(기본 켜짐). */
  channelOn?: boolean;
}

export interface WorkspaceHarness {
  service: WorkspaceService;
  database: AppDatabase;
  config: WorkspaceConfig;
  agent: FakeAgent;
  store: WorkspaceStore;
  events: IssueEventBus;
  notifications: Notifications;
  approvals: WorkspaceApprovals;
  checkpoints: WorkspaceCheckpoints;
  models: AgentModels;
  /** 임시 폴더(홈·작업 공간 폴더·되돌리기 지점이 다 이 안에 있다). */
  root: string;
  /** 사용자 홈으로 쓰는 폴더. */
  home: string;
  /** 메신저로 나간 글. */
  sent: string[];
  usage: { limited: boolean };
  /** 폴더를 만들고 실제 경로를 돌려준다. */
  folder(name: string): string;
  /** 폴더를 만들어 작업 공간으로 등록한다. */
  register(name: string, input?: Partial<SaveInput>): Promise<Workspace>;
  turn(id: number): WorkspaceTurn;
  /** 차례의 이벤트 글(`종류 글`). */
  log(turnId: number): string[];
  settle(): Promise<void>;
  close(): void;
}

export function workspaceHarness(options: WorkspaceHarnessOptions = {}): WorkspaceHarness {
  const env: Record<string, string> = { ...options.env };
  const config = workspaceConfig((key) => env[key]);
  const database = openMemoryDatabase();
  // 서비스와 같은 함수로 실제 경로를 구한다(Bun 의 realpathSync 는 Windows 의 짧은 이름 RUNNER~1 을 펴지 않는다)
  const root = realPath(mkdtempSync(join(tmpdir(), 'workspace-harness-')));
  const home = join(root, 'home');
  mkdirSync(home);
  let clock = Date.UTC(2026, 10, 16, 0, 0, 0);
  const now = () => (clock += 1000);
  const store = new WorkspaceStore(database.db, now);
  const events = new IssueEventBus(database.db, now);
  const notifications = new Notifications(database.db, now);
  const approvals = new WorkspaceApprovals(now);
  const checkpoints = new WorkspaceCheckpoints(join(root, 'work', 'workspace-ckpt'));
  const agent = new FakeAgent();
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
  const usage = { limited: false };
  const sent: string[] = [];
  let ids = 0;
  const service = new WorkspaceService({
    config,
    port: 8777,
    store,
    agent,
    events,
    notifications,
    approvals,
    checkpoints,
    models: () => models,
    usage: { isLimited: () => usage.limited, limitUntilText: () => '14:20' },
    catalog: options.catalog ?? null,
    channel: { enabled: () => options.channelOn ?? true, send: (text) => void sent.push(text) },
    home,
    newId: () => `sid-${++ids}`,
    now,
  });
  const folder = (name: string) => {
    const dir = join(root, 'folders', name);
    mkdirSync(dir, { recursive: true });
    return realPath(dir);
  };

  return {
    service,
    database,
    config,
    agent,
    store,
    events,
    notifications,
    approvals,
    checkpoints,
    models,
    root,
    home,
    sent,
    usage,
    folder,
    register(name, input = {}) {
      return service.save(null, { name, path: folder(name), ...input });
    },
    turn(id) {
      const found = store.find(id);
      if (found === null) {
        throw new Error(`차례 #${id} 가 없다`);
      }
      return found;
    },
    log(turnId) {
      return events.events(eventId(turnId), 0, 1000).map((e) => `${e.kind} ${e.message}`);
    },
    async settle() {
      await service.idle();
    },
    close() {
      database.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
