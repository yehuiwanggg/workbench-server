import { defineConfig } from 'vitest/config'

// PGlite 用 wasm 内存，多 worker 并行在开发机上会 OOM；单线程跑完整套件即可。
export default defineConfig({
  test: {
    pool: 'threads',
    poolOptions: { threads: { singleThread: true } },
  },
})