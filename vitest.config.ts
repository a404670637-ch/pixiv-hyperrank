import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // 120k 压测断言依赖 CPU 稳定；并行跑多个测试文件会引入调度噪声（best 会从 ~5ms 漂到 >10ms）。
    fileParallelism: false,
    reporters: ['default'],
  },
});
