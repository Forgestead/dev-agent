import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { type EnvMap, envValue, isBlank } from '@forgestead/agent-core/config/env.ts';
import { type AccessConfig, accessConfig } from '@forgestead/agent-core/http/access-control.ts';
import { log } from '@forgestead/agent-core/log.ts';
import type { PeerOptions } from '@forgestead/agent-core/platform/peers.ts';
import { detectRunMode, type RunMode } from '@forgestead/agent-core/platform/run-mode.ts';

import pkg from '../../package.json' with { type: 'json' };
import { type GitHubConfig, githubConfig } from './github.ts';
import { type IssueConfig, issueConfig, parseBool, parseCount } from './issue.ts';
import { type MaintainConfig, maintainConfig } from './maintain.ts';
import { type McpConfig, mcpConfig } from './mcp.ts';
import { peersConfig } from './peers.ts';
import { type PlatformConfig, platformConfig } from './platform.ts';
import { type ResearchConfig, researchConfig } from './research.ts';
import { type TelegramConfig, telegramConfig } from './telegram.ts';
import { type UsageConfig, usageConfig } from './usage.ts';
import { type WorkspaceConfig, workspaceConfig } from './workspace.ts';

export const DEFAULT_PORT = 8777;

export interface AppConfig {
  /** 작업 디렉터리(홈): `.env`·DB·로그가 놓이는 곳. 실행한 현재 디렉터리다. */
  readonly home: string;
  readonly version: string;
  /** 화면 포트(`ADMIN_PORT`). 신뢰하는 루프백 Origin 도 이 값으로 정한다. */
  readonly port: number;
  readonly access: AccessConfig;
  readonly runMode: RunMode;
  /** 화면 정적 파일 폴더. 없으면 화면 없이 API 만 뜬다. */
  readonly staticDir: string | null;
  readonly agent: AgentConfig;
  readonly github: GitHubConfig;
  readonly issue: IssueConfig;
  readonly research: ResearchConfig;
  readonly workspace: WorkspaceConfig;
  readonly maintain: MaintainConfig;
  readonly mcp: McpConfig;
  /** Telegram 메신저 어댑터(`PLATFORM_MESSENGER=telegram` 일 때만 쓰인다). */
  readonly telegram: TelegramConfig;
  /** 포트 구현체 고르기(`PLATFORM_MESSENGER`). */
  readonly platform: PlatformConfig;
  readonly usage: UsageConfig;
  /** 떠 있는 플랫폼 찾기(`FORGESTEAD_RUN_DIR`, `FORGESTEAD_PEERS` — research·video 와 같은 키). 상단바의 전환 메뉴가 쓴다. */
  readonly peers: PeerOptions;
}

/** 코딩 에이전트의 실행 파일과 단계별 기본값. 모델·노력은 화면에서 바꾼 값(`bot_setting`)이 먼저다 — 여기는 초기값. */
export interface AgentConfig {
  /** Claude Code 실행 파일(`CLAUDE_EXE_COMMAND`). 비면 자동으로 찾는다(`agent/claude/locator.ts`). */
  readonly exeCommand: string | null;
  /** 못 찾았을 때 PATH 에 맡길 이름(`CLAUDE_CLI_COMMAND`). */
  readonly cliCommand: string;
  /** 개발(수정) 모델·노력. 기획(분석)의 초기값이기도 하다. */
  readonly model: string;
  readonly effort: string;
  /** 테스트(검증) 모델. 비면 개발 모델. */
  readonly verifyModel: string | null;
  readonly verifyEffort: string;
  /** 분석 1회 실행 상한. */
  readonly timeoutMs: number;
  readonly maxTurns: number;
  /** 수정 1회 실행 상한. 0 이면 분석 값. */
  readonly fixTimeoutMs: number;
  readonly fixMaxTurns: number;
  /** 리뷰어 1회 실행 상한. 0 이면 분석 값. */
  readonly reviewerTimeoutMs: number;
  /** 무응답 상한: 이 시간 동안 세션의 출력이 없으면 멈춘 것으로 보고 중단한다. 0 = 끔. */
  readonly idleTimeoutMs: number;
}

/**
 * 화면 파일 폴더(소스에서 실행할 때의 기본 위치 — `server/static`).
 * 빌드한 실행 파일에서는 소스 경로가 가상 폴더(`/$bunfs/root`, Windows `B:\~BUN\root`)라 기본 위치가 없다 —
 * 그대로 풀면 `/static` 같은 엉뚱한 절대 경로가 된다(실측). 실행 파일은 안에 넣은 화면을 내준다(`http/embedded-static.ts`).
 */
const SOURCE_STATIC_DIR = /\$bunfs|~BUN/.test(import.meta.dir) ? null : resolve(import.meta.dir, '../../static');

export function loadConfig(osEnv: EnvMap, fileEnv: ReadonlyMap<string, string>, home: string): AppConfig {
  const get = (key: string) => envValue(osEnv, fileEnv, key);
  return {
    home,
    version: pkg.version,
    port: parsePort(get('ADMIN_PORT')),
    access: accessConfig(get('ACCESS_ALLOWED_ORIGINS'), get('ACCESS_ALLOWED_HOSTS')),
    runMode: detectRunMode(osEnv),
    staticDir: staticDir(get('DEV_AGENT_STATIC_DIR')),
    agent: agentConfig(get),
    github: githubConfig(
      get('GITHUB_TOKEN'),
      get('GITHUB_API_URL'),
      parseBool('GITHUB_TRUSTED_AUTHORS_ONLY', get('GITHUB_TRUSTED_AUTHORS_ONLY'), true),
    ),
    issue: issueConfig(get),
    research: researchConfig(get),
    workspace: workspaceConfig(get),
    maintain: maintainConfig(get),
    mcp: mcpConfig(get),
    telegram: telegramConfig(get),
    platform: platformConfig(get),
    usage: usageConfig(get),
    peers: peersConfig(get),
  };
}

function agentConfig(get: (key: string) => string | undefined): AgentConfig {
  const text = (key: string, fallback: string) => (isBlank(get(key)) ? fallback : get(key)!.trim());
  const count = (key: string, fallback: number) => parseCount(key, get(key), fallback);
  return {
    exeCommand: isBlank(get('CLAUDE_EXE_COMMAND')) ? null : get('CLAUDE_EXE_COMMAND')!.trim(),
    cliCommand: text('CLAUDE_CLI_COMMAND', 'claude'),
    model: text('ISSUE_AGENT_MODEL', 'opus'),
    effort: text('ISSUE_AGENT_EFFORT', 'high'),
    verifyModel: isBlank(get('ISSUE_VERIFY_MODEL')) ? null : get('ISSUE_VERIFY_MODEL')!.trim(),
    verifyEffort: text('ISSUE_VERIFY_EFFORT', 'medium'),
    timeoutMs: count('ISSUE_AGENT_TIMEOUT_MS', 3_600_000),
    maxTurns: count('ISSUE_AGENT_MAX_TURNS', 80),
    fixTimeoutMs: count('ISSUE_AGENT_FIX_TIMEOUT_MS', 14_400_000),
    fixMaxTurns: count('ISSUE_AGENT_FIX_MAX_TURNS', 600),
    reviewerTimeoutMs: count('ISSUE_VERIFY_REVIEWER_TIMEOUT_MS', 3_600_000),
    idleTimeoutMs: count('ISSUE_AGENT_IDLE_TIMEOUT_MS', 2_700_000),
  };
}

/** 포트는 십진 숫자 1~65535 만 받는다. 0(빈 포트)은 화면 주소가 기동마다 달라지므로 받지 않는다. */
function parsePort(value: string | undefined): number {
  if (isBlank(value)) {
    return DEFAULT_PORT;
  }
  const text = value.trim();
  const port = /^\d{1,5}$/.test(text) ? Number(text) : Number.NaN;
  if (!(port >= 1 && port <= 65535)) {
    log.warn(`ADMIN_PORT 값을 읽을 수 없어 기본 포트 ${DEFAULT_PORT} 을 씁니다.`);
    return DEFAULT_PORT;
  }
  return port;
}

function staticDir(configured: string | undefined): string | null {
  const dir = isBlank(configured) ? SOURCE_STATIC_DIR : resolve(configured.trim());
  return dir !== null && existsSync(dir) ? dir : null;
}
