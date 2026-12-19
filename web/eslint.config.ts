import simpleImportSort from 'eslint-plugin-simple-import-sort';
import tseslint from 'typescript-eslint';

// 네 저장소가 함께 쓰는 설정(core src/lint/eslint.ts). 화면 앱은 core 를 server 의 설치본에서 읽는다(server 에서 bun install 먼저)
import { forgesteadLint } from '../server/node_modules/@forgestead/agent-core/src/lint/eslint.ts';

export default forgesteadLint({ parser: tseslint.parser, simpleImportSort }, { ignores: ['.claude/**'] });
