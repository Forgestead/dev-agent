import { readEnvFile } from '@forgestead/agent-core/config/env.ts';
import { embeddedStatic } from '@forgestead/agent-core/http/embedded-static.ts';
import { type Listener, PortInUseError, listen } from '@forgestead/agent-core/http/listen.ts';
import { fileLogPath, log, startFileLog, stopFileLog } from '@forgestead/agent-core/log.ts';
import { type AnnounceHandle, announcePlatform } from '@forgestead/agent-core/platform/peers.ts';
import { supervised } from '@forgestead/agent-core/platform/run-mode.ts';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ENV_FILE, ensureEnvFile } from './boot/env-template.ts';
import { findLegacyKeys, legacyHints } from './boot/legacy-env.ts';
import { createServices } from './boot/services.ts';
import { makeShutdown } from './boot/shutdown.ts';
import { loadConfig } from './config/config.ts';
import { devSelf } from './config/peers.ts';
import { type AppDatabase, openDatabase } from './db/open.ts';
import { createHandler } from './http/app.ts';
import { runImport } from './importer/cli.ts';
import { devProgram } from './maintain/program.ts';
import { systemRoutes } from './http/system-routes.ts';

/**
 * 진입점. 작업 디렉터리(홈)는 실행한 현재 디렉터리다. 로그는 표준 출력과 홈의 `logs/dev-agent.log`(`log.ts`)에 남긴다.
 * `--check`: 임시 홈에서 첫 기동(설정 틀·DB 만들기)을 하고 상태 API 가 답하는지 스스로 확인한 뒤 끝낸다
 * (빌드한 실행 파일의 기동 확인용 — 실행한 폴더에는 아무것도 남기지 않는다).
 * `--import <원본> [--replace]`: 옛 설치(Java 판)의 DB 를 이 홈으로 옮기고 끝낸다(`importer/cli.ts`).
 */
async function main(): Promise<void> {
  // 지금 도는 프로그램을 가장 먼저(다른 초기화 전) 잡는다. 실행 파일 방식은 만들 때 파일 id 를 잡으므로, DB 열기·
  // 마이그레이션 뒤에 잡으면 그 사이 업데이터가 mv 로 넣은 새 파일이 기준이 되어 「재시작 적용」이 끝까지 안 뜬다
  const program = devProgram();
  const checkOnly = process.argv.includes('--check');
  const home = checkOnly ? mkdtempSync(join(tmpdir(), 'dev-agent-check-')) : process.cwd();
  if (checkOnly) {
    // 어떻게 끝나든(준비 단계에서 실패해도) 임시 홈을 지운다. 정리는 확인의 결과가 아니다.
    process.on('exit', () => {
      // 지운 뒤에 찍히는 줄이 임시 홈(로그 폴더)을 다시 만들지 않게 파일 로그부터 끈다
      stopFileLog();
      try {
        rmSync(home, { recursive: true, force: true });
      } catch {
        // 못 지워도 종료 코드는 그대로
      }
    });
  }
  // 홈이 정해졌으니 파일 로그를 켠다(실패하면 경고만 내고 표준 출력으로 계속 간다)
  startFileLog(home);
  // 처리되지 않은 오류도 스택을 로그 파일에 남긴다. 전처럼 1 로 끝낸다(처리기가 없을 때 Bun 도 1 로 끝낸다 — 실측).
  process.on('uncaughtException', (e) => fatal('처리되지 않은 예외', e));
  process.on('unhandledRejection', (reason) => fatal('처리되지 않은 거부', reason));

  ensureEnvFile(home);
  const fileEnv = readEnvFile(join(home, ENV_FILE));
  for (const hint of legacyHints(findLegacyKeys(fileEnv.keys(), Object.keys(process.env)))) {
    log.warn(hint);
  }
  const config = loadConfig(process.env, fileEnv, home);

  // 포트를 먼저 잡고 나서 DB 를 연다. 같은 홈에서 이미 도는 인스턴스가 있으면 포트에서 멈추므로,
  // 그 인스턴스가 쓰는 DB 를 새 버전이 먼저 올려 버리는 일이 없다.
  const listener = listenOrExit(checkOnly ? 0 : config.port);
  const database = openOrExit(home);

  // 접근 보호가 믿는 Origin 은 실제로 연 포트로 정한다(`--check` 는 빈 포트를 받는다).
  // --check 는 다른 플랫폼에 알리지도 찾지도 않는다(임시 인스턴스가 사용자의 알림 ~/.forgestead/run/dev.json 을 덮어쓰지 않게)
  const live = { ...config, port: listener.port, peers: checkOnly ? { ...config.peers, enabled: false } : config.peers };
  const services = createServices(live, database, { program });
  // 기동 정리(작업 중이던 세션 닫기)를 끝낸 뒤에 요청을 받는다 — 그 전의 요청은 503
  // --check 는 메신저를 받지도 보내지도 않는다(운영 중인 봇과 같은 토큰이 OS 환경에 있을 수 있다)
  await services.start({ messenger: !checkOnly });

  // 다른 플랫폼에 떴다고 알린 것(요청을 받기 시작한 뒤에 쓴다). 끝날 때 이 프로세스가 쓴 알림만 지운다
  let announced: AnnounceHandle | null = null;
  // 정리(플랫폼 알림 → 수신 루프 → 서버 → DB)가 실패하거나 멈춰도 요청한 코드로 끝낸다(감시자가 코드로 다시 띄울지 정한다)
  const shutdown = makeShutdown(
    [
      // 먼저 지운다 — 서버가 내려가는 동안 다른 플랫폼의 메뉴가 이 인스턴스로 옮겨 가지 않게
      { name: '플랫폼 알림', run: () => announced?.close() },
      { name: '서비스', run: () => services.stop() },
      { name: '서버', run: () => listener.server.stop(true) },
      { name: 'DB', run: () => database.close() },
    ],
    (code) => process.exit(code),
  );
  // 재시작·종료 API: 정리한 뒤 종료 코드로 끝낸다(10 이면 감시자가 다시 띄운다)
  const system = systemRoutes({ supervised: supervised(live.runMode), busy: () => services.status.busy(), exit: (code) => void shutdown(code) });
  listener.serve(createHandler(live, { status: services.status, routes: [...services.routes, system] }));
  // 요청을 받기 시작했으니 알린다(research·video 의 전환 메뉴가 이 포트를 부른다). 바로 돌아오고 던지지 않는다.
  // 정리 단계를 거치지 않고 끝나도(처리되지 않은 오류) 지운다 — close() 는 동기이고 여러 번 불러도 된다
  announced = announcePlatform(devSelf(live), live.peers);
  process.on('exit', () => announced?.close());

  if (checkOnly) {
    await shutdown((await selfCheck(listener.port)) ? 0 : 1);
  }

  // 끌 때 DB 를 닫는다(WAL 을 본 파일에 합친다). 터미널 창을 닫으면 오는 SIGHUP 도 같다 — 처리기가 없으면 정리 없이 끝나
  // 플랫폼 알림(~/.forgestead/run/dev.json)이 남는다
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGHUP', () => void shutdown(0));

  const logFile = fileLogPath();
  log.info(`Dev Agent ${config.version} — http://127.0.0.1:${listener.port}/ (홈: ${home}${logFile === null ? '' : `, 로그: ${logFile}`})`);
  if (config.staticDir === null && embeddedStatic() === null) {
    log.warn('화면 파일 폴더를 찾지 못했습니다. API 만 동작합니다.');
  }
}

/** 처리되지 않은 오류: 스택(없으면 글)을 로그에 남기고 1 로 끝낸다. 남기다 실패해도 끝낸다(처리기 안에서 던지지 않는다). */
function fatal(kind: string, reason: unknown): never {
  try {
    const detail = reason instanceof Error ? (reason.stack ?? `${reason.name}: ${reason.message}`) : String(reason);
    log.error(`${kind}로 끝냅니다: ${detail}`);
  } catch {
    // 끝내는 것이 먼저다
  }
  process.exit(1);
}

function openOrExit(home: string): AppDatabase {
  try {
    return openDatabase(home);
  } catch (e) {
    log.error(`DB 를 열지 못했습니다: ${(e as Error).message}`);
    process.exit(1);
  }
}

function listenOrExit(port: number): Listener {
  try {
    return listen(port);
  } catch (e) {
    if (e instanceof PortInUseError) {
      log.error(`포트 ${port} 을 이미 쓰고 있습니다. 실행 중인 Dev Agent 를 끄거나 ADMIN_PORT 를 바꾸세요.`);
      process.exit(1);
    }
    throw e;
  }
}

/**
 * 띄운 서버의 상태 API 를 불러 응답을 찍고, 첫 화면(`/` → `/home`)이 화면 앱으로 뜨는지 본다(릴리스 실행 파일은 화면을 안에 넣었다).
 * 끝으로 로그 파일(임시 홈 안)에 한 줄을 써 본다 — 이 OS 에서 파일 로그가 꺼지지 않는지(CI 가 세 OS 에서 돌린다).
 * 하나라도 받지 못하면 이유를 찍고 false.
 */
async function selfCheck(port: number): Promise<boolean> {
  // 프록시 환경변수가 있으면 Bun 의 fetch 는 루프백 요청도 프록시로 보낸다(실측) → 이 주소는 건너뛰게 한다
  for (const key of ['NO_PROXY', 'no_proxy']) {
    process.env[key] = [process.env[key], '127.0.0.1'].filter(Boolean).join(',');
  }
  let step = '상태 API';
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/system/status`);
    console.log(await res.text());
    if (!res.ok) {
      return false;
    }
    step = '첫 화면';
    const home = await fetch(`http://127.0.0.1:${port}/`);
    const type = home.headers.get('content-type') ?? '';
    const page = await home.text();
    if (!home.ok || !type.startsWith('text/html') || !page.includes('id="root"')) {
      log.error(`첫 화면이 뜨지 않습니다(${home.status} ${type}). 화면 앱을 넣지 않은 빌드이거나(web 에서 bun run build) 화면 폴더를 찾지 못했습니다.`);
      return false;
    }
    console.log(`화면: ${new URL(home.url).pathname} (${page.length}자)`);
    log.info('기동 확인: 상태 API 와 첫 화면이 답했습니다.');
    const logFile = fileLogPath();
    if (logFile === null || !existsSync(logFile)) {
      log.error('로그 파일에 쓰지 못했습니다(위의 경고를 보세요).');
      return false;
    }
    console.log(`로그: ${logFile}`);
    return true;
  } catch (e) {
    log.error(`${step}을 부르지 못했습니다: ${(e as Error).message}`);
    return false;
  }
}

if (process.argv.includes('--import')) {
  process.exit(await runImport(process.argv.slice(2), process.cwd()));
}
await main();
