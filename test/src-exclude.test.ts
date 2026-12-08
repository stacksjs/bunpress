import type { BunPressConfig } from '../packages/bunpress/src/types'
import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildDocs } from '../packages/bunpress/bin/cli'
import { buildRssFeed } from '../packages/bunpress/src/rss'
import { excludedSource, findMarkdownFiles } from '../packages/bunpress/src/markdown-pages'
import { buildSearchIndex } from '../packages/bunpress/src/search-index'
import { startServer } from '../packages/bunpress/src/serve'
import { buildSitemap } from '../packages/bunpress/src/sitemap'

// `srcExclude`: markdown kept beside the docs (decision records, runbooks)
// that is never a page anywhere the site is built, served, indexed or listed.

const temporary: string[] = []
const srcExclude = ['adr/**', 'runbooks/*.md']

const config: BunPressConfig = {
  verbose: false,
  title: 'srcExclude fixture',
  url: 'https://docs.example.test',
  markdown: {},
  srcExclude,
  i18n: { enabled: false, locales: ['en'] },
  themeConfig: { nav: [], sidebar: {} },
  sitemap: { enabled: false },
  rss: { enabled: false },
  robots: { enabled: false },
  search: { enabled: false },
}

async function fixture(): Promise<{ root: string, docs: string, out: string, configFile: string }> {
  const root = await mkdtemp(join(tmpdir(), 'bunpress-src-exclude-'))
  temporary.push(root)
  const files: Record<string, string> = {
    'docs/index.md': '# Home\n\nPublic landing page.\n',
    'docs/guides/start.md': '---\ntitle: Start\ndate: 2026-12-01\n---\n# Start\n\nA public guide.\n',
    'docs/adr/0001-internal.md': '---\ntitle: Internal decision\ndate: 2026-12-02\n---\n# Internal decision\n\nsecretword lives here.\n',
    'docs/runbooks/restart.md': '# Restart\n\nsecretword in a runbook.\n',
    'docs/runbooks/public/overview.md': '# Overview\n\nStill a page: the pattern is one level deep.\n',
  }
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), contents)
  }
  const configFile = join(root, 'site.config.ts')
  await writeFile(configFile, `export default ${JSON.stringify(config)}\n`)
  return { root, docs: join(root, 'docs'), out: join(root, 'out'), configFile }
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

test('matches paths relative to docsDir', () => {
  const excluded = excludedSource(srcExclude)
  expect(excluded('adr/0001-internal.md')).toBe(true)
  expect(excluded('./adr/nested/deeper.md')).toBe(true)
  expect(excluded('runbooks/restart.md')).toBe(true)
  expect(excluded('runbooks/public/overview.md')).toBe(false)
  expect(excluded('guides/start.md')).toBe(false)
  expect(excludedSource()('adr/0001-internal.md')).toBe(false)
})

test('excluded files are not found as pages', async () => {
  const f = await fixture()
  const pages = (await findMarkdownFiles(f.docs, srcExclude)).map(path => path.slice(f.docs.length + 1)).sort()
  expect(pages).toEqual(['guides/start.md', 'index.md', 'runbooks/public/overview.md'])
})

test('the build writes no page for an excluded file', async () => {
  const f = await fixture()
  expect(await buildDocs({ dir: f.docs, outdir: f.out, config: f.configFile, searchIndex: false })).toBe(true)
  for (const path of ['index.html', 'guides/start/index.html', 'runbooks/public/overview/index.html'])
    expect(await Bun.file(join(f.out, '.bunpress', path)).exists()).toBe(true)
  for (const path of ['adr/0001-internal/index.html', 'runbooks/restart/index.html'])
    expect(await Bun.file(join(f.out, '.bunpress', path)).exists()).toBe(false)
}, 30000)

test('the dev server does not serve an excluded file', async () => {
  const f = await fixture()
  const { url, stop } = await startServer({ port: 0, root: f.docs, watch: false, quiet: true, config })
  try {
    expect((await fetch(`${url}/guides/start`)).status).toBe(200)
    expect((await fetch(`${url}/adr/0001-internal`)).status).toBe(404)
    expect((await fetch(`${url}/runbooks/restart`)).status).toBe(404)
  }
  finally {
    stop()
  }
})

test('search, sitemap and feed leave excluded files out', async () => {
  const f = await fixture()
  const records = await buildSearchIndex(f.docs, { ...config, search: { enabled: true } })
  expect(JSON.stringify(records)).not.toContain('secretword')
  expect(records.length).toBeGreaterThan(0)

  const sitemap = await buildSitemap(f.docs, { ...config, sitemap: { enabled: true, baseUrl: 'https://docs.example.test' } })
  expect(sitemap).toContain('/guides/start')
  expect(sitemap).not.toContain('/adr/')
  expect(sitemap).not.toContain('/runbooks/restart')

  const feed = await buildRssFeed(f.docs, config)
  expect(feed).toContain('Start')
  expect(feed).not.toContain('Internal decision')
})

test('a page that links to an excluded file fails the build instead of leaking it', async () => {
  const f = await fixture()
  await writeFile(join(f.docs, 'guides/leak.md'), '# Leak\n\n[decision](../adr/0001-internal.md)\n')
  expect(await buildDocs({ dir: f.docs, outdir: f.out, config: f.configFile, searchIndex: false })).toBe(false)
}, 30000)
