/**
 * Deploy command - Deploys BunPress docs to AWS using ts-cloud
 * Supports both Route53 DNS and external DNS providers (Porkbun, GoDaddy)
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { BunPressConfig, DnsProviderOptions } from '../../src/types'
import { buildDocs, resolveConfig } from '../cli'
import { Spinner, logSuccess, logError, logInfo } from '../utils'

// ts-cloud is an optional peer dependency: it is ~27MB of AWS SDK that only
// `bunpress deploy` needs, so it is imported dynamically and by a variable
// specifier, which also keeps it out of tsc resolution and the bundle.
// eslint-disable-next-line ts/no-require-imports -- hidden from tsc resolution
const tsCloudModule = '@stacksjs/ts-cloud'

export const BUNPRESS_CLOUDFRONT_REWRITE_COMMENT = 'Rewrite BunPress directory-style clean URLs to index.html'

export const BUNPRESS_CLOUDFRONT_REWRITE_CODE = `function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var lastSegment = uri.substring(uri.lastIndexOf('/') + 1);

  if (uri.endsWith('/')) {
    request.uri = uri + 'index.html';
  }
  else if (lastSegment.indexOf('.') === -1) {
    request.uri = uri + '/index.html';
  }

  return request;
}`

/**
 * Load ts-cloud, turning a missing optional peer into an actionable message
 * rather than an unhandled module-resolution error.
 */
async function loadTsCloud(): Promise<any> {
  try {
    return await import(tsCloudModule)
  }
  catch (error) {
    throw new Error(
      'Deploying requires @stacksjs/ts-cloud, which is an optional dependency.\n'
      + 'Install it with:  bun add -d @stacksjs/ts-cloud\n'
      + `Original error: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export interface DeployOptions {
  config?: string
  dir?: string
  outdir?: string
  region?: string
  bucket?: string
  domain?: string
  subdomain?: string
  baseDomain?: string
  stackName?: string
  hostedZoneId?: string
  certificateArn?: string
  verbose?: boolean
  dryRun?: boolean
  skipBuild?: boolean
  skipDns?: boolean
  clean?: boolean
  invalidate?: boolean
  dnsProvider?: string // 'porkbun' | 'godaddy' | 'route53'
}

/**
 * Ensure the CloudFront viewer-request URL rewrite function maps BunPress
 * extensionless URLs (`/guide/install`) to directory index files (`/guide/install/index.html`)
 * rather than flat `.html` files.
 */
export async function ensureDirectoryIndexRewriteFunction(
  tsCloud: any,
  options: {
    stackName?: string
    distributionId?: string
    verbose?: boolean
  },
): Promise<boolean> {
  const { stackName, distributionId, verbose = false } = options
  if (!tsCloud?.CloudFrontClient)
    return false

  try {
    const cloudfront = new tsCloud.CloudFrontClient()
    let functionName: string | undefined

    if (distributionId && typeof cloudfront.getDistributionConfig === 'function') {
      try {
        const dist = await cloudfront.getDistributionConfig(distributionId)
        const associations = dist?.DistributionConfig?.DefaultCacheBehavior?.FunctionAssociations?.Items ?? []
        const viewerRequestFn = associations.find((a: any) => a?.EventType === 'viewer-request' && a?.FunctionARN)
        if (viewerRequestFn?.FunctionARN) {
          const match = String(viewerRequestFn.FunctionARN).match(/:function\/([^/]+)$/)
          if (match)
            functionName = match[1]
        }
      }
      catch {
        // Fall back to stack-name convention below
      }
    }

    if (!functionName && stackName && !stackName.startsWith('existing-')) {
      functionName = `${stackName}-url-rewrite`
    }

    if (!functionName)
      return false

    const live = await cloudfront.describeFunction({ Name: functionName, Stage: 'LIVE' })
    const liveComment = live?.FunctionSummary?.FunctionConfig?.Comment
    if (liveComment === BUNPRESS_CLOUDFRONT_REWRITE_COMMENT) {
      if (verbose)
        console.log(`[cloudfront] Rewrite function ${functionName} already configured for directory-style clean URLs`)
      return true
    }

    const dev = await cloudfront.describeFunction({ Name: functionName, Stage: 'DEVELOPMENT' })
    if (!dev?.ETag)
      return false

    if (verbose)
      console.log(`[cloudfront] Updating ${functionName} to rewrite clean URLs to /index.html...`)

    const updated = await cloudfront.updateFunction({
      Name: functionName,
      FunctionCode: BUNPRESS_CLOUDFRONT_REWRITE_CODE,
      FunctionConfig: {
        Comment: BUNPRESS_CLOUDFRONT_REWRITE_COMMENT,
        Runtime: 'cloudfront-js-2.0',
      },
      IfMatch: dev.ETag,
    })

    await cloudfront.publishFunction({
      Name: functionName,
      IfMatch: updated.ETag,
    })

    if (verbose)
      console.log(`[cloudfront] Published ${functionName} to LIVE`)

    return true
  }
  catch (error: any) {
    if (verbose) {
      console.warn(`[cloudfront] Could not verify/update URL rewrite function: ${error?.message || error}`)
    }
    return false
  }
}

/**
 * Get DNS provider configuration from options and environment
 */
function getDnsProviderConfig(
  providerOptions?: DnsProviderOptions,
  providerOverride?: string,
): any {
  const provider = providerOverride || providerOptions?.provider

  if (!provider || provider === 'route53') {
    return null // Use Route53 (default AWS)
  }

  if (provider === 'porkbun') {
    const apiKey = providerOptions?.apiKey || process.env.PORKBUN_API_KEY
    const secretKey = providerOptions?.secretKey || process.env.PORKBUN_SECRET_KEY

    if (!apiKey || !secretKey) {
      throw new Error(
        'Porkbun API credentials not found. Set PORKBUN_API_KEY and PORKBUN_SECRET_KEY environment variables, ' +
        'or configure them in bunpress.config.ts under cloud.dnsProvider',
      )
    }

    return {
      provider: 'porkbun',
      apiKey,
      secretKey,
    }
  }

  if (provider === 'godaddy') {
    const apiKey = providerOptions?.apiKey || process.env.GODADDY_API_KEY
    const apiSecret = providerOptions?.secretKey || process.env.GODADDY_API_SECRET
    const environment = providerOptions?.environment || (process.env.GODADDY_ENVIRONMENT as 'production' | 'ote' | undefined)

    if (!apiKey || !apiSecret) {
      throw new Error(
        'GoDaddy API credentials not found. Set GODADDY_API_KEY and GODADDY_API_SECRET environment variables, ' +
        'or configure them in bunpress.config.ts under cloud.dnsProvider',
      )
    }

    return {
      provider: 'godaddy',
      apiKey,
      apiSecret,
      environment,
    }
  }

  throw new Error(`Unknown DNS provider: ${provider}. Supported: porkbun, godaddy, route53`)
}

/**
 * Main deploy command
 */
export async function deployCommand(options: DeployOptions = {}): Promise<boolean> {
  const bunPressConfig = await resolveConfig(options)
  const cloudConfig = bunPressConfig.cloud || {}
  const verbose = options.verbose ?? bunPressConfig.verbose ?? false

  // Everything below is CloudFormation, S3 and CloudFront. Someone who writes a
  // different driver has asked for something this command cannot do, and the
  // useful answer is to say so - not to deploy to AWS anyway and let them find
  // out from the bill.
  if (cloudConfig.driver && cloudConfig.driver !== 'aws') {
    logError(`Unsupported cloud driver: ${cloudConfig.driver}. Only 'aws' is implemented.`)
    return false
  }

  // Merge options with config
  const region = options.region || cloudConfig.region || 'us-east-1'
  const domain = options.domain || cloudConfig.domain
  const subdomain = options.subdomain || cloudConfig.subdomain
  const baseDomain = options.baseDomain || cloudConfig.baseDomain
  const bucket = options.bucket || cloudConfig.bucket
  const stackName = options.stackName || cloudConfig.stackName
  const hostedZoneId = options.hostedZoneId || cloudConfig.hostedZoneId
  const certificateArn = options.certificateArn || cloudConfig.certificateArn
  const cacheControl = cloudConfig.cacheControl || 'max-age=31536000, public'
  const outDir = options.outdir || bunPressConfig.outDir || './dist'
  const sourceDir = join(outDir, '.bunpress')
  const invalidateCache = options.invalidate === false ? false : cloudConfig.invalidateCache

  // Determine full domain
  let fullDomain: string | undefined
  if (domain) {
    fullDomain = domain
  }
  else if (subdomain && baseDomain) {
    fullDomain = `${subdomain}.${baseDomain}`
  }

  // Generate site name for CloudFormation stack
  const siteName = fullDomain?.replace(/\./g, '-') || 'bunpress-site'

  // Check for DNS provider configuration (skipped when --skip-dns is requested)
  let dnsProviderConfig: any = null
  const requestedExternalProvider = options.dnsProvider || cloudConfig.dnsProvider?.provider
  const useExternalDns = Boolean(requestedExternalProvider && requestedExternalProvider !== 'route53')

  if (!options.skipDns) {
    try {
      dnsProviderConfig = getDnsProviderConfig(cloudConfig.dnsProvider, options.dnsProvider)
    }
    catch (error: any) {
      logError(error.message)
      return false
    }
  }
  else if (useExternalDns) {
    dnsProviderConfig = { provider: requestedExternalProvider }
  }

  if (options.dryRun) {
    logInfo('Dry run mode - no changes will be made')
    console.log('\nConfiguration:')
    console.log(`  Region: ${region}`)
    console.log(`  Site Name: ${siteName}`)
    console.log(`  Source Dir: ${sourceDir}`)
    console.log(`  Bucket: ${bucket || 'auto-generated'}`)
    console.log(`  Domain: ${fullDomain || 'not specified'}`)
    console.log(`  Stack Name: ${stackName || `${siteName}-static-site`}`)
    console.log(`  DNS Provider: ${dnsProviderConfig?.provider || 'route53 (AWS)'}${options.skipDns ? ' (skipped)' : ''}`)
    if (!useExternalDns) {
      console.log(`  Hosted Zone ID: ${hostedZoneId || 'auto-detected'}`)
    }
    console.log(`  Certificate ARN: ${certificateArn || 'auto-created'}`)
    console.log(`  Build Docs: ${options.skipBuild ? 'skipped (--skip-build)' : 'yes'}`)
    console.log(`  Clean Bucket: ${options.clean ? 'yes' : 'no'}`)
    console.log(`  Invalidate Cache: ${invalidateCache === false ? 'no' : 'yes'}`)
    return true
  }

  // Check AWS credentials
  if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
    logError('AWS credentials not found. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY environment variables.')
    return false
  }

  const spinner = new Spinner('Building documentation...')

  try {
    // Step 1: Build the docs (unless --skip-build)
    if (!options.skipBuild) {
      if (!verbose) spinner.start()
      const buildSuccess = await buildDocs({
        config: options.config,
        dir: options.dir,
        outdir: options.outdir,
        verbose,
      })
      if (!buildSuccess) {
        if (!verbose) spinner.fail('Build failed')
        return false
      }
      if (!verbose) spinner.succeed('Documentation built successfully')
    }
    else if (!existsSync(sourceDir)) {
      logError(`Built documentation directory not found at ${sourceDir}. Run 'bunpress build' first or omit --skip-build.`)
      return false
    }

    // Step 2: Deploy using ts-cloud
    if (!verbose) {
      spinner.text = 'Deploying infrastructure with CloudFormation...'
      spinner.start()
    }
    else {
      console.log('\nDeploying with CloudFormation...')
      if (useExternalDns) {
        console.log(`Using external DNS provider: ${dnsProviderConfig!.provider}${options.skipDns ? ' (DNS verification skipped)' : ''}`)
      }
    }

    const tsCloud = await loadTsCloud()
    let result: any

    if (useExternalDns && fullDomain) {
      // Deploy with external DNS provider (Porkbun, GoDaddy)
      const deployConfig: any = {
        siteName,
        region,
        domain: fullDomain,
        bucket,
        stackName,
        certificateArn,
        cacheControl,
        defaultRootObject: 'index.html',
        errorDocument: '404.html',
        sourceDir,
        cleanBucket: options.clean ?? false,
        skipDnsVerification: options.skipDns ?? false,
        dnsProvider: dnsProviderConfig!,
        tags: {
          Project: 'BunPress',
          Environment: cloudConfig.environment || 'production',
        },
        // Forwarded to ts-cloud: both default to true there, so only an
        // explicit false is passed through.
        invalidateCache,
        waitForInvalidation: cloudConfig.waitForInvalidation,
        onProgress: createProgressHandler(spinner, verbose),
      }

      result = await tsCloud.deployStaticSiteWithExternalDnsFull(deployConfig)
    }
    else {
      // Deploy with Route53 (AWS DNS)
      const deployConfig: any = {
        siteName,
        region,
        bucket,
        domain: fullDomain,
        subdomain,
        baseDomain,
        stackName,
        hostedZoneId,
        certificateArn,
        cacheControl,
        defaultRootObject: 'index.html',
        errorDocument: '404.html',
        sourceDir,
        cleanBucket: options.clean ?? false,
        tags: {
          Project: 'BunPress',
          Environment: cloudConfig.environment || 'production',
        },
        // Forwarded to ts-cloud: both default to true there, so only an
        // explicit false is passed through.
        invalidateCache,
        waitForInvalidation: cloudConfig.waitForInvalidation,
        onProgress: createProgressHandler(spinner, verbose),
      }

      result = await tsCloud.deployStaticSiteFull(deployConfig)
    }

    if (!result.success) {
      if (!verbose) spinner.fail('Deployment failed')
      logError(result.message)
      return false
    }

    // Step 3: Ensure CloudFront rewrites extensionless clean URLs (`/guide`)
    // to BunPress's directory-style files (`/guide/index.html`).
    await ensureDirectoryIndexRewriteFunction(tsCloud, {
      stackName: result.stackName,
      distributionId: result.distributionId,
      verbose,
    })

    // Success output
    console.log('\n' + '='.repeat(50))
    logSuccess('Deployment complete!')
    console.log('='.repeat(50))

    console.log(`\nCloudFormation Stack: ${result.stackName}`)
    console.log(`S3 Bucket: ${result.bucket}`)

    if (result.distributionId) {
      console.log(`CloudFront Distribution: ${result.distributionId}`)
      console.log(`CloudFront Domain: ${result.distributionDomain}`)
    }

    if (result.filesUploaded !== undefined) {
      console.log(`Files Uploaded: ${result.filesUploaded}`)
    }

    if (useExternalDns) {
      console.log(`DNS Provider: ${dnsProviderConfig!.provider}`)
    }

    if (result.domain) {
      console.log(`\nYour site: https://${result.domain}`)
    }
    else if (result.distributionDomain) {
      console.log(`\nYour site: https://${result.distributionDomain}`)
    }

    return true
  }
  catch (error: any) {
    if (!verbose) spinner.fail('Deployment failed')
    logError(error.message)
    if (verbose && error.stack) {
      console.error(error.stack)
    }
    return false
  }
}

/**
 * Create a progress handler for deployment
 */
function createProgressHandler(spinner: Spinner, verbose: boolean) {
  return (stage: string, detail?: string) => {
    if (verbose) {
      console.log(`[${stage}] ${detail || ''}`)
    }
    else {
      switch (stage) {
        case 'infrastructure':
          spinner.text = detail || 'Deploying CloudFormation stack...'
          spinner.start()
          break
        case 'clean':
          spinner.text = detail || 'Cleaning old files from S3...'
          break
        case 'upload':
          if (detail) {
            spinner.text = detail.startsWith('Uploading') ? detail : `Uploading ${detail}`
          }
          break
        case 'invalidate':
          spinner.text = 'Invalidating CloudFront cache...'
          break
        case 'complete':
          spinner.succeed('Deployment complete!')
          break
      }
    }
  }
}
