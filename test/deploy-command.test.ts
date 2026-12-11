import { describe, expect, it } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BUNPRESS_CLOUDFRONT_REWRITE_CODE,
  BUNPRESS_CLOUDFRONT_REWRITE_COMMENT,
  deployCommand,
  ensureDirectoryIndexRewriteFunction,
  getApexDomain,
  resolveCloudflareHostnames,
} from '../packages/bunpress/bin/commands/deploy'

describe('BUNPRESS_CLOUDFRONT_REWRITE_CODE', () => {
  const runHandler = (uri: string): string => {
    // eslint-disable-next-line no-new-func
    const fn = new Function('event', `${BUNPRESS_CLOUDFRONT_REWRITE_CODE}\nreturn handler(event);`)
    const result = fn({ request: { uri } })
    return result.uri
  }

  it('rewrites root and trailing-slash directories to index.html', () => {
    expect(runHandler('/')).toBe('/index.html')
    expect(runHandler('/guide/')).toBe('/guide/index.html')
  })

  it('rewrites extensionless clean URLs to directory-style index.html', () => {
    expect(runHandler('/intro')).toBe('/intro/index.html')
    expect(runHandler('/features/pipelines')).toBe('/features/pipelines/index.html')
    expect(runHandler('/v0.3/guide')).toBe('/v0.3/guide/index.html')
  })

  it('leaves asset files with extensions untouched', () => {
    expect(runHandler('/search-index.json')).toBe('/search-index.json')
    expect(runHandler('/sitemap.xml')).toBe('/sitemap.xml')
    expect(runHandler('/images/logo.svg')).toBe('/images/logo.svg')
  })
})

describe('ensureDirectoryIndexRewriteFunction', () => {
  it('updates and publishes the CloudFront function when it still appends .html', async () => {
    const calls: string[] = []
    class MockCloudFrontClient {
      async getDistributionConfig() {
        calls.push('getDistributionConfig')
        return {
          DistributionConfig: {
            DefaultCacheBehavior: {
              FunctionAssociations: {
                Items: [
                  {
                    EventType: 'viewer-request',
                    FunctionARN: 'arn:aws:cloudfront::123456789012:function/den-shell-org-static-site-url-rewrite',
                  },
                ],
              },
            },
          },
        }
      }

      async describeFunction({ Stage }: { Name: string, Stage?: string }) {
        calls.push(`describe:${Stage}`)
        if (Stage === 'LIVE') {
          return {
            ETag: 'etag-live',
            FunctionSummary: {
              FunctionConfig: { Comment: 'Append .html extension to URLs without extensions' },
            },
          }
        }
        return { ETag: 'etag-dev', FunctionSummary: {} }
      }

      async updateFunction(opts: any) {
        calls.push(`update:${opts.Name}:${opts.IfMatch}`)
        expect(opts.FunctionCode).toBe(BUNPRESS_CLOUDFRONT_REWRITE_CODE)
        expect(opts.FunctionConfig.Comment).toBe(BUNPRESS_CLOUDFRONT_REWRITE_COMMENT)
        return { ETag: 'etag-updated' }
      }

      async publishFunction(opts: any) {
        calls.push(`publish:${opts.Name}:${opts.IfMatch}`)
        return {}
      }
    }

    const updated = await ensureDirectoryIndexRewriteFunction(
      { CloudFrontClient: MockCloudFrontClient },
      { stackName: 'den-shell-org-static-site', distributionId: 'E1234567890' },
    )

    expect(updated).toBe(true)
    expect(calls).toEqual([
      'getDistributionConfig',
      'describe:LIVE',
      'describe:DEVELOPMENT',
      'update:den-shell-org-static-site-url-rewrite:etag-dev',
      'publish:den-shell-org-static-site-url-rewrite:etag-updated',
    ])
  })

  it('skips updating when LIVE already carries the directory-index rewrite', async () => {
    const calls: string[] = []
    class MockCloudFrontClient {
      async describeFunction({ Stage }: { Name: string, Stage?: string }) {
        calls.push(`describe:${Stage}`)
        return {
          ETag: 'etag-live',
          FunctionSummary: {
            FunctionConfig: { Comment: BUNPRESS_CLOUDFRONT_REWRITE_COMMENT },
          },
        }
      }

      async updateFunction() {
        calls.push('update')
        return { ETag: 'x' }
      }
    }

    const ok = await ensureDirectoryIndexRewriteFunction(
      { CloudFrontClient: MockCloudFrontClient },
      { stackName: 'den-shell-org-static-site' },
    )

    expect(ok).toBe(true)
    expect(calls).toEqual(['describe:LIVE'])
  })
})

describe('deployCommand --config and --dry-run', () => {
  it('resolves explicit --config and succeeds in dry-run mode with --skip-dns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bp-deploy-'))
    const cfg = join(dir, 'den.config.ts')
    writeFileSync(cfg, `export default {
      outDir: './docs/dist',
      cloud: {
        driver: 'aws',
        region: 'us-east-1',
        domain: 'den-shell.org',
        dnsProvider: { provider: 'porkbun' },
      },
    }\n`)

    const ok = await deployCommand({
      config: cfg,
      dryRun: true,
      skipDns: true,
      skipBuild: true,
    })

    expect(ok).toBe(true)
  })

  it('supports driver: cloudflare in dry-run mode and resolves apex/www hostnames', async () => {
    expect(getApexDomain('den-shell.org')).toBe('den-shell.org')
    expect(getApexDomain('docs.den-shell.org')).toBe('den-shell.org')
    expect(resolveCloudflareHostnames('den-shell.org')).toEqual(['den-shell.org', 'www.den-shell.org'])
    expect(resolveCloudflareHostnames('den-shell.org', false)).toEqual(['den-shell.org'])
    expect(resolveCloudflareHostnames('docs.den-shell.org')).toEqual(['docs.den-shell.org'])

    const dir = mkdtempSync(join(tmpdir(), 'bp-cf-'))
    const cfg = join(dir, 'cf.config.ts')
    writeFileSync(cfg, `export default {
      outDir: './docs/dist',
      cloud: {
        driver: 'cloudflare',
        project: 'den-shell',
        domain: 'den-shell.org',
        dnsProvider: { provider: 'porkbun' },
      },
    }\n`)

    const ok = await deployCommand({
      config: cfg,
      dryRun: true,
      skipBuild: true,
    })

    expect(ok).toBe(true)
  })
})
