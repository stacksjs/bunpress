import { describe, expect, it } from 'bun:test'
import { markdownToHtml, wrapInLayout } from '../packages/bunpress/src/serve'

describe('screen gallery presentation in BunPress', () => {
  it('injects screen gallery CSS, interactive filter/lightbox script, and prefixes basePath on gallery assets', async () => {
    const md = [
      '# Every Screen',
      '',
      '<div class="bp-screens-gallery" data-bp-screens-gallery data-bp-view-mode="stage">',
      '',
      '<section class="bp-screen-group" data-bp-screen-group>',
      '',
      '## Home',
      '',
      '### Home',
      '',
      '<div class="bp-screen-showcase" data-screen-id="index" data-screen-title="Home" data-screen-route="/">',
      '  <div class="bp-screen-profile-group" data-profile="guest">',
      '    <div class="bp-device-stage">',
      '      <figure class="bp-device-frame" data-device="desktop" data-viewport="desktop" data-scheme="light" data-profile="guest">',
      '        <div class="bp-device-shell">',
      '          <div class="bp-device-screen"><img src="/screens/index/guest-desktop.png" alt="Home, Desktop" width="1440" height="900" loading="lazy"></div>',
      '        </div>',
      '      </figure>',
      '    </div>',
      '  </div>',
      '</div>',
      '',
      '</section>',
      '',
      '</div>',
    ].join('\n')

    const { html: body } = await markdownToHtml(md, process.cwd())
    // Markdown headings inside <section> with surrounding blank lines still render as real headings for TOC indexing.
    expect(body).toContain('<h2')
    expect(body).toContain('<h3')

    const html = await wrapInLayout(
      body,
      {
        verbose: false,
        title: 'App Docs',
        markdown: {},
        basePath: '/docs',
      } as any,
      '/screens',
    )

    expect(html).toContain('.bp-device-frame')
    expect(html).toContain('.bp-lightbox')
    expect(html).toContain('data-bp-screen-gallery="1"')
    expect(html).toContain('bp:navigated')
    expect(html).toContain('src="/docs/screens/index/guest-desktop.png"')
  })
})
