/** workerd 在 nodejs_compat 下提供 node:async_hooks 的 AsyncLocalStorage; 项目不装 @types/node, 只声明用到的部分 */
declare module 'node:async_hooks' {
  export class AsyncLocalStorage<T> {
    getStore(): T | undefined;
    run<R>(store: T, fn: () => R): R;
  }
}
