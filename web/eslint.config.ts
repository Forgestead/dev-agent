import reactHooks from 'eslint-plugin-react-hooks';
import simpleImportSort from 'eslint-plugin-simple-import-sort';
import tseslint from 'typescript-eslint';

// 네 저장소가 함께 쓰는 설정(core src/lint/eslint.ts). 화면 앱은 core 를 server 의 설치본에서 읽는다(server 에서 bun install 먼저)
import { forgesteadLint } from '../server/node_modules/@forgestead/agent-core/src/lint/eslint.ts';

export default [
  ...forgesteadLint({ parser: tseslint.parser, simpleImportSort }, { ignores: ['.claude/**'] }),
  // 화면 코드에 이미 이 규칙을 끄는 주석이 있다(의존 배열을 일부러 비운 곳) — 규칙을 켜 두어 그 주석이 뜻을 갖게 한다
  { files: ['**/*.tsx', '**/*.ts'], plugins: { 'react-hooks': reactHooks }, rules: { 'react-hooks/exhaustive-deps': 'error' } },
];
