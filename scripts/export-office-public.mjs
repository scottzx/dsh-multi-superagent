#!/usr/bin/env node
/**
 * Export the Kitten 2.5D virtual office as clean, standalone public assets (SVG + PNG, light + dark).
 *
 *   node scripts/export-office-public.mjs [--out <dir>]... [--no-png]
 *
 * Default outputs: the website asset directory and a backup in `.artifacts/maowis-office-export/`.
 * Pipeline: bundle `export-office-public.render.tsx` with tsdown (the repo's bundler) -> render the real `OfficeScene`
 * with a generic demo model -> resolve CSS variables per theme, inline the scene CSS, strip internal attributes
 * -> sanitize-scan -> Chrome headless PNG (2x) -> LICENSE-NOTICE.txt + README.md.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'tsdown'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const SITE_DIR = '/Users/scott/Documents/01-开发项目/一芥产品/offical-website/public/assets/maowis-office'
const BACKUP_DIR = join(root, '.artifacts/maowis-office-export')

const args = process.argv.slice(2)
const outDirs = []
for (let i = 0; i < args.length; i++) if (args[i] === '--out') outDirs.push(resolve(args[++i]))
const skipPng = args.includes('--no-png')
if (outDirs.length === 0) outDirs.push(SITE_DIR, BACKUP_DIR)

// ---------- 1. bundle + render ----------
const buildDir = join(root, '.artifacts/.office-export-build')
const stub = (suffix, code) => ({
  name: `stub:${suffix}`,
  resolveId: source => (source.endsWith(suffix) ? `\0stub:${suffix}` : undefined),
  load: id => (id === `\0stub:${suffix}` ? { code, moduleType: 'js' } : undefined),
})
await build({
  config: false,
  entry: { render: join(root, 'scripts/export-office-public.render.tsx') },
  outDir: buildDir,
  format: 'esm',
  platform: 'node',
  clean: true,
  dts: false,
  logLevel: 'warn',
  // The scene only needs pure geometry/markup; stub the two app-runtime modules it imports for unrelated purposes.
  plugins: [
    stub('workspace-model.ts', 'export const WORKSPACE_ROOT_ID = "root"; export const isWorkspaceRoot = () => false'),
    stub('session-status-dot.tsx', 'export const NativeStateDot = () => null'),
  ],
  deps: { neverBundle: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/server'] },
})
const bundlePath = readdirFirst(buildDir, /^render\.m?js$/)
const { renderRaw } = await import(pathToFileURL(bundlePath).href)
const raw = renderRaw()
rmSync(buildDir, { recursive: true, force: true })

function readdirFirst(dir, re) {
  const f = readdirSync(dir).find(n => re.test(n))
  if (!f) throw new Error(`bundle not found in ${dir}`)
  return join(dir, f)
}

// ---------- 2. theme variables + scene CSS from office.css ----------
const css = readFileSync(join(root, 'src/client/office/office.css'), 'utf8')
const cssLines = css.split('\n')
const parseVars = body => Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]))
const lightBody = cssLines.find(l => l.startsWith('.dt-off-shell {'))
const darkBody = cssLines.find(l => l.startsWith('body[data-ds-dark-theme] .dt-off-shell {'))
if (!lightBody || !darkBody) throw new Error('office.css theme variable rules not found')
const lightVars = parseVars(lightBody)
const darkVars = { ...lightVars, ...parseVars(darkBody) }
const THEMES = {
  light: { vars: lightVars, bg1: lightVars['--off-bg-1'], bg2: lightVars['--off-bg-2'], title: '亮色' },
  dark: { vars: darkVars, bg1: darkVars['--off-bg-1'], bg2: darkVars['--off-bg-2'], title: '暗色' },
}

/** Replace every `var(--x, fallback)` / `var(--x)` with the theme's concrete value (nested-paren safe). */
function resolveVars(text, vars) {
  let out = text
  for (let guard = 0; guard < 1e6 && out.includes('var('); guard++) {
    const start = out.lastIndexOf('var(')
    let depth = 0
    let end = -1
    for (let i = start + 3; i < out.length; i++) {
      if (out[i] === '(') depth++
      else if (out[i] === ')' && --depth === 0) { end = i; break }
    }
    if (end < 0) throw new Error('unbalanced var(')
    const inner = out.slice(start + 4, end)
    const comma = inner.indexOf(',')
    const name = (comma < 0 ? inner : inner.slice(0, comma)).trim()
    const fallback = comma < 0 ? undefined : inner.slice(comma + 1).trim()
    const value = vars[name] ?? fallback
    if (value === undefined) throw new Error(`unresolved CSS variable ${name}`)
    out = out.slice(0, start) + value + out.slice(end + 1)
  }
  return out
}

const SCENE_RULE = /^(\.dt-off-node|\.dt-off-flow-|\.dt-off-tether|\.dt-off-collab-arc|\.dt-off-steam|\.dt-off-runner|\.dt-off-belt|\.dt-off-led|\.char-actor)/
function sceneCss(themeName, vars) {
  const scope = `svg.maowis.maowis-${themeName}`
  const rules = []
  const keyframes = []
  for (const line of cssLines) {
    const l = line.trim()
    if (l.startsWith('@keyframes ')) { keyframes.push(l); continue }
    if (!SCENE_RULE.test(l)) continue
    if (/\[data-(dimmed|selected)/.test(l) || l.includes(':focus-visible')) continue // interaction states: not part of a static concept image
    const brace = l.indexOf('{')
    const selectors = l.slice(0, brace).split(',').map(s => `${scope} ${s.trim()}`).join(', ')
    rules.push(`${selectors} ${l.slice(brace).replace('cursor: pointer; ', '')}`)
  }
  const body = rules.join('\n')
  const used = keyframes.filter(k => body.includes(`animation: ${k.split(' ')[1]} `) || body.includes(`animation: ${k.split(' ')[1]};`))
  const font = `${scope} text { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Segoe UI", Helvetica, Arial, sans-serif; }`
  const reduce = `@media (prefers-reduced-motion: reduce) { ${scope} *, ${scope} *::before, ${scope} *::after { animation: none !important; } }`
  return resolveVars([font, body, ...used, reduce].join('\n'), vars)
}

// ---------- 3. per-theme SVG assembly ----------
const DATA_KEEP = new Set(['data-active', 'data-alert', 'data-highlighted'])
const esc = s => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

function buildSvg(themeName) {
  const theme = THEMES[themeName]
  const W = raw.width
  const H = Math.ceil(raw.height)
  const ariaLabel = (raw.svg.match(/^<svg[^>]*aria-label="([^"]*)"/) ?? [])[1]
  if (!ariaLabel) throw new Error('root aria-label not found')
  let inner = raw.svg.replace(/^<svg[^>]*>/, '').replace(/<\/svg>\s*$/, '')

  inner = inner
    .replace(/<title>[\s\S]*?<\/title>/g, '')
    .replace(/ (role="button"|tabindex="\d+"|aria-pressed="[^"]*"|aria-label="[^"]*")/g, '')
    .replace(/ (data-[\w-]+)="[^"]*"/g, (m, name) => (DATA_KEEP.has(name) ? m : ''))
    .replace(/ dsh-role-[\w-]+/g, '')
    .replace(/layer-desk-group/g, 'layer-furniture')
    .replace(/>DSH<\/text>/g, '>内置</text>')
    .replace(/dt-off-iso-grid/g, `maowis-grid-${themeName}`)

  const gradId = `maowis-bg-${themeName}`
  const gradR = Math.hypot(W * 0.5, H * 0.82).toFixed(1) // CSS `circle at 50% 18%` farthest-corner radius
  const head =
    `<title>${esc(ariaLabel)}</title>\n` +
    `<desc>${esc('猫维斯虚拟办公室产品概念图（' + theme.title + '）：指挥中枢、项目区、临时工位与猫薄荷休息区。演示数据，不含任何真实业务信息。')}</desc>\n` +
    `<style>\n${sceneCss(themeName, theme.vars)}\n</style>\n` +
    `<defs><radialGradient id="${gradId}" gradientUnits="userSpaceOnUse" cx="${W / 2}" cy="${(H * 0.18).toFixed(1)}" r="${gradR}">` +
    `<stop offset="0" stop-color="${theme.bg2}"/><stop offset="1" stop-color="${theme.bg1}"/></radialGradient></defs>\n` +
    `<rect width="${W}" height="${H}" fill="url(#${gradId})"/>\n`
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" class="maowis maowis-${themeName}" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" ` +
    `preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(ariaLabel)}">\n` +
    head + resolveVars(inner, theme.vars) + `\n</svg>\n`
  return { svg, W, H }
}

// ---------- 4. sanitize scan ----------
const FORBIDDEN = /1ACP|dsh-superagent|DSH|Alice@|session-|sk-|token|\/Users\/|\b1[3-9]\d{9}\b|@[a-z0-9.-]+\.(com|cn)|jobId|traceId|todo/
const FORBIDDEN_CI = /dsh|1acp|superagent|jobid|traceid|ticket|session|cwd|workbench/i
function scan(name, svg) {
  const problems = []
  for (const [label, re] of [['forbidden', FORBIDDEN], ['forbidden-ci', FORBIDDEN_CI], ['var-ref', /var\(--/], ['script', /<script/i], ['href', /href\s*=/i], ['url(http', /url\(\s*['"]?https?:/i], ['data-attr', /\sdata-(?!active|alert|highlighted)[\w-]+=/]]) {
    const m = svg.match(re)
    if (m) problems.push(`${label}: ${m[0]}`)
  }
  if (problems.length) throw new Error(`sanitize scan failed for ${name}:\n  ${problems.join('\n  ')}`)
}

// ---------- 5. PNG via Chrome headless ----------
function pngSize(file) {
  const b = readFileSync(file)
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }
}
function screenshot(svgPath, pngPath, W, H) {
  const tmp = mkdtempSync(join(tmpdir(), 'maowis-shot-'))
  const html = join(tmp, 'page.html')
  writeFileSync(html, `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;overflow:hidden;background:transparent}img{display:block;width:${W}px;height:${H}px}</style><img src="${pathToFileURL(svgPath).href}" width="${W}" height="${H}">`)
  try {
    execFileSync(CHROME, [
      '--headless=new', `--screenshot=${pngPath}`, `--window-size=${W},${H}`, '--hide-scrollbars', '--force-device-scale-factor=2',
      '--force-prefers-reduced-motion', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${join(tmp, 'profile')}`,
      '--virtual-time-budget=3000', pathToFileURL(html).href,
    ], { stdio: 'pipe', timeout: 60_000 })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  const { w, h } = pngSize(pngPath)
  if (w !== W * 2 || h !== H * 2) throw new Error(`PNG size ${w}x${h} != expected ${W * 2}x${H * 2}`)
}

// ---------- 6. write everything ----------
const license = readFileSync(join(root, 'LICENSE'), 'utf8').trim()
const built = {}
const workDir = mkdtempSync(join(tmpdir(), 'maowis-out-'))
for (const name of ['light', 'dark']) {
  const { svg, W, H } = buildSvg(name)
  if (process.env.MW_DUMP) writeFileSync('/tmp/mw-'+name+'.svg', svg)
  scan(`maowis-office-${name}.svg`, svg)
  const svgPath = join(workDir, `maowis-office-${name}.svg`)
  writeFileSync(svgPath, svg)
  const pngPath = join(workDir, `maowis-office-${name}@2x.png`)
  if (!skipPng) screenshot(svgPath, pngPath, W, H)
  built[name] = { W, H, svg, svgPath, pngPath }
}
const { W, H } = built.light
const kb = f => `${(statSync(f).size / 1024).toFixed(0)} KB`

const notice = `Maowis Office concept art (maowis-office-*.svg / maowis-office-*@2x.png)

These assets are exported from the Kitten 2.5D virtual office of the
dsh-superagent project and contain demo data only.

License: MIT License
Copyright (c) 2026 DeepSeek Harness Team

The copyright notice and the permission notice below must be included in all
copies or substantial portions of these assets.

----------------------------------------------------------------------

${license}
`

const readme = () => `# 猫维斯虚拟办公室 · 产品概念图

小猫 2.5D 虚拟办公室的公开版导出素材，用于官网「猫维斯」产品概念图模块。画面里的所有名称、数量与状态均为**通用演示数据**，不含任何真实业务信息。

## 文件清单

| 文件 | 说明 | 尺寸 | 大小 |
| --- | --- | --- | --- |
| \`maowis-office-light.svg\` | 亮色，含 CSS 动画 | viewBox \`0 0 ${W} ${H}\`，默认 ${W}×${H} px | ${kb(built.light.svgPath)} |
| \`maowis-office-dark.svg\` | 暗色，含 CSS 动画 | viewBox \`0 0 ${W} ${H}\`，默认 ${W}×${H} px | ${kb(built.dark.svgPath)} |
| \`maowis-office-light@2x.png\` | 亮色静态图（2x） | ${W * 2}×${H * 2} px | ${kb(built.light.pngPath)} |
| \`maowis-office-dark@2x.png\` | 暗色静态图（2x） | ${W * 2}×${H * 2} px | ${kb(built.dark.pngPath)} |
| \`LICENSE-NOTICE.txt\` | 授权声明（MIT，含完整正文） | - | - |

- SVG 与 PNG 都带**不透明的场景背景**（亮色 \`${THEMES.light.bg1}\` ↔ \`${THEMES.light.bg2}\` 径向渐变，暗色 \`${THEMES.dark.bg1}\` ↔ \`${THEMES.dark.bg2}\`），页面圆角、留白与外框请由官网容器自行处理（如 \`border-radius\` + \`overflow: hidden\`）。
- 画面比例 ${W}:${H}，宽高比 ≈ ${(W / H).toFixed(3)}。
- SVG 自包含：颜色已解析为具体值，样式与动画内联在 \`<style>\` 中，无脚本、无外链、不依赖任何字体文件（中文使用系统字体回退：PingFang SC / Microsoft YaHei / Noto Sans CJK SC 等）。

## 用法

### 1. \`<img>\`（推荐）

\`\`\`html
<img src="/assets/maowis-office/maowis-office-light.svg" width="${W}" height="${H}" alt="猫维斯虚拟办公室" style="max-width:100%;height:auto">
\`\`\`

\`<img>\` 方式加载的 SVG 里的 **CSS 动画会正常播放**（浏览器在图片沙箱内执行 SVG 自带的 CSS，不执行脚本）。

按站点主题切换亮/暗：

\`\`\`html
<picture>
  <source srcset="/assets/maowis-office/maowis-office-dark.svg" media="(prefers-color-scheme: dark)">
  <img src="/assets/maowis-office/maowis-office-light.svg" alt="猫维斯虚拟办公室" style="max-width:100%;height:auto">
</picture>
\`\`\`

静态兜底（\`@2x\` PNG，如邮件、社交分享图、不支持动画的场景）：

\`\`\`html
<img src="/assets/maowis-office/maowis-office-light@2x.png" width="${W}" height="${H}" alt="猫维斯虚拟办公室">
\`\`\`

### 2. 内联 SVG

把 SVG 文件内容直接粘进页面（或用框架的 raw 导入）。所有样式选择器都限定在 \`svg.maowis.maowis-light\` / \`svg.maowis.maowis-dark\` 下，同一页面同时内联亮、暗两套也不会互相影响；内部 id 也带主题后缀。

\`\`\`html
<div class="office-art"><!-- 此处粘贴 maowis-office-light.svg 的内容 --></div>
\`\`\`

内联时 SVG 自带 \`width\`/\`height\`，响应式请加 CSS：\`.office-art svg { width: 100%; height: auto; }\`。

### 减少动画（prefers-reduced-motion）

SVG 内已内置：当用户系统开启「减少动态效果」时，\`@media (prefers-reduced-motion: reduce)\` 会关闭全部动画（画面保持静态，信息不丢失）。若官网想自行控制（例如首屏性能优先），可对非首屏使用 \`@2x\` PNG，或用 \`<picture>\` 在 \`prefers-reduced-motion: reduce\` 时切到 PNG：

\`\`\`html
<picture>
  <source srcset="/assets/maowis-office/maowis-office-light@2x.png" media="(prefers-reduced-motion: reduce)">
  <img src="/assets/maowis-office/maowis-office-light.svg" alt="猫维斯虚拟办公室">
</picture>
\`\`\`

## 授权

- 资产为本团队原创的 UI 概念图，源自 dsh-superagent 的小猫虚拟办公室。
- 授权：**MIT License**，\`Copyright (c) 2026 DeepSeek Harness Team\`。使用、复制或再分发时**需保留版权声明与许可声明**（见 \`LICENSE-NOTICE.txt\`）。

## 复现

在 dsh-superagent 仓库根目录执行：

\`\`\`bash
node scripts/export-office-public.mjs
\`\`\`

脚本使用仓库内的 \`OfficeScene\`（\`src/client/office/office-scene.tsx\`，经 \`src/client/office/index.ts\` 公开入口）与 \`scripts/export-office-public.render.tsx\` 中的手写演示数据渲染，样式取自 \`src/client/office/office.css\`；PNG 由本机 Google Chrome headless 截图。
`

for (const dir of outDirs) {
  mkdirSync(dir, { recursive: true })
  for (const name of ['light', 'dark']) {
    writeFileSync(join(dir, `maowis-office-${name}.svg`), built[name].svg)
    if (!skipPng) writeFileSync(join(dir, `maowis-office-${name}@2x.png`), readFileSync(built[name].pngPath))
  }
  writeFileSync(join(dir, 'LICENSE-NOTICE.txt'), notice)
  writeFileSync(join(dir, 'README.md'), readme())
  console.log(`wrote ${dir}`)
}
for (const name of ['light', 'dark']) {
  const png = !skipPng && existsSync(built[name].pngPath) ? ` png=${pngSize(built[name].pngPath).w}x${pngSize(built[name].pngPath).h} ${kb(built[name].pngPath)}` : ''
  console.log(`${name}: viewBox 0 0 ${built[name].W} ${built[name].H} svg=${kb(built[name].svgPath)}${png}`)
}
rmSync(workDir, { recursive: true, force: true })
