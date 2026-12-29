/**
 * 导出 OpenAPI 3.1 文档到仓库根目录 openapi/control-plane.json。
 * 移动端和网关都以这份产物为准生成/校验客户端类型。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { buildApp } from '../src/app.js'
import { decorateOpenApi } from '../src/openapi.js'
import { loadConfig } from '../src/config.js'

const config = loadConfig({ CP_ACCESS_SECRET: 'openapi-export-secret-openapi-export', CP_DATA_DIR: '' } as NodeJS.ProcessEnv)
const { app, close } = await buildApp({ config })
const spec = decorateOpenApi(app.swagger())
const outputDir = path.resolve(process.cwd(), '../../openapi')
mkdirSync(outputDir, { recursive: true })
writeFileSync(path.join(outputDir, 'control-plane.json'), `${JSON.stringify(spec, null, 2)}\n`)
console.log(`OpenAPI 已写入 ${path.join(outputDir, 'control-plane.json')}`)
await close()
