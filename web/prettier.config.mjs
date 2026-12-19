// 네 저장소가 함께 쓰는 Prettier 설정(core src/lint/prettier.json). package.json 의 "prettier" 는 상대 경로를 읽지 못한다
import config from '../server/node_modules/@forgestead/agent-core/src/lint/prettier.json' with { type: 'json' };

export default config;
