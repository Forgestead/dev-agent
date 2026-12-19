import { forgesteadLint } from '@forgestead/agent-core/lint/eslint.ts';
import simpleImportSort from 'eslint-plugin-simple-import-sort';
import tseslint from 'typescript-eslint';

// 네 저장소가 함께 쓰는 설정(core src/lint/eslint.ts). `bun run lint` 로 돌린다
export default forgesteadLint({ parser: tseslint.parser, simpleImportSort }, { ignores: ['static/**', 'src/db/migrations/**'] });
