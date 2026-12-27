// 构建期常量, 由 vite.config.ts 的 define 注入
declare const __DEMO__: boolean;
/** 当前构建的版本, 由 scripts/changelog.mjs 从提交历史算出 (#45) */
declare const __BUILD__: import('../../scripts/changelog.mjs').Current;
