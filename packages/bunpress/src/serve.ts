import type { MarkdownLinkOrigins, MarkdownPageContext } from './markdown-pages'
import { renderBreadcrumb, renderDocPager, resolveDocTrail, sidebarSectionsFor } from './doc-trail'
import { createMarkdownPageCatalog, findMarkdownFiles, rewriteMarkdownSourceLinks } from './markdown-pages'
import type { BunPressConfig, Frontmatter, NavItem, SidebarItem } from './types'
import { Glob, YAML } from 'bun'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import process from 'node:process'
import { config, defaultConfig } from './config'
import { clearDataCache, loadDataFiles } from './data-loader'
import { darkModeFallbackCSS } from './dark-mode-fallback'
import { hoistComponentStyles, HOISTED_STYLE_ATTRIBUTE } from './hoist-styles'
import { minifyCss } from './minify-css'
import { isLongPage, LONG_PAGE_CLASS, longPageCss } from './long-page'
import { getSyntaxHighlightingStyles, highlightCode, setLanguageAliases } from './highlighter'
import type { ResolvedI18n } from './i18n'
import { buildEditUrl, formatLastUpdated, resolveLastUpdated } from './page-meta'
import {
  configForLocale,
  generateHreflangTags,
  generateLocaleDetectionScript,
  loadI18nTranslations,
  localeLabel,
  localizeUrl,
  resolveI18nConfig,
  splitLocaleFromPath,
} from './i18n'
import type { SearchRuntimeConfig } from './search-index'
import { buildSearchIndex, buildSearchRuntimeConfig, SEARCH_INDEX_PATH } from './search-index'
import { withCodeMasked } from './markdown-fences'
import { clearComponentCache, resolveStxComponents } from './stx-components'
import { clearTemplateCache, render } from './template-loader'
import { messagePreviewCSS, renderMessagePreview } from './message-previews'
import { screenGalleryCSS, screenGalleryScript } from './screen-gallery'
import { getThemeCSS } from './themes'
import { buildTocHierarchy, defaultTocConfig, extractHeadings, filterHeadings, generateInlineTocHtml, generateSlug, markdownHeadingText, reserveUniqueSlug } from './toc'
import { getConfiguredBasePath, siteUrl } from './site-url'

export { getConfiguredBasePath } from './site-url'
import { decodeHtmlEntities, escapeHtmlAttribute } from './html-entities'

export { decodeHtmlEntities } from './html-entities'

/**
 * Generate sidebar HTML from BunPress config.
 *
 * Read from three places: VitePress-style `themeConfig`, then top level, then
 * legacy `markdown`. `nav` has always accepted a top-level value and `sidebar`
 * has not, so a config that set both side by side - which is how thirty-one of
 * ours are written - got its nav and silently lost its sidebar.
 *
 * Top level is checked before `markdown` rather than after it because
 * `defaultConfig` ships a placeholder `markdown.sidebar`. That default is always
 * present after the merge, so anything ordered behind it is unreachable: a
 * site's own sidebar would lose to a stub listing pages it does not have.
 */
async function generateSidebar(config: BunPressConfig, currentPath: string): Promise<string> {
  const sidebarSections = sidebarSectionsFor(config, currentPath)
  if (sidebarSections.length === 0)
    return ''

  const sectionsHtml = await Promise.all(sidebarSections.map(async (section) => {
    // A top-level page is a destination, not an empty collapsible section.
    // Linked groups also retain their destination through the recursive renderer.
    if (section.link) {
      const { html } = renderSidebarItems(config, [section], currentPath, 0)
      return await render('sidebar-section', { heading: '', items: html, collapsedClass: '' })
    }
    const { html, active } = section.items
      ? renderSidebarItems(config, section.items, currentPath, 0)
      : { html: '', active: false }

    return await render('sidebar-section', {
      heading: await render('sidebar-section-heading', { title: section.text }),
      items: html,
      // A section holding the page being read opens, whatever its config says:
      // a reader who followed a link into it should see where they are.
      collapsedClass: section.collapsed && !active ? ' collapsed' : '',
    })
  }))

  return await render('sidebar', {
    sections: sectionsHtml.join(''),
  })
}

/**
 * A sidebar's items, to any depth.
 *
 * An item with `items` of its own is a group: its title (a link too, when it
 * has one) and its items one step further in, collapsible like a section. Only
 * the first level used to be drawn, so a group's items never appeared at all,
 * and a site with more pages than one flat list can hold had to split them into
 * sibling sections. A group holding the page being read opens even when it is
 * configured `collapsed`.
 *
 * Returns the markup and whether the current page is somewhere inside.
 */
function renderSidebarItems(config: BunPressConfig, items: SidebarItem[], currentPath: string, depth: number): { html: string, active: boolean } {
  let anyActive = false
  const html = items.map((item) => {
    const isPage = !!item.link && item.link === currentPath
    if (item.items?.length) {
      const inner = renderSidebarItems(config, item.items, currentPath, depth + 1)
      const active = isPage || inner.active
      anyActive ||= active
      const collapsed = item.collapsed && !active
      const title = item.link
        ? `<a class="BPSidebarGroup-link${isPage ? ' is-active' : ''}" href="${prefixRootPath(config, item.link)}">${item.text}</a>`
        : `<span class="BPSidebarGroup-text">${item.text}</span>`
      return `<li class="BPSidebarGroup${collapsed ? ' collapsed' : ''}${active ? ' has-active' : ''}" style="--bp-sidebar-depth:${depth}">`
        + `<div class="BPSidebarGroup-head">${title}`
        + `<button class="BPSidebarGroup-toggle" type="button" aria-expanded="${collapsed ? 'false' : 'true'}" aria-label="Toggle ${item.text.replace(/"/g, '&quot;')}" onclick="toggleSidebarGroup(this)">`
        + '<svg class="chevron" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path></svg>'
        + '</button></div>'
        + `<div class="BPSidebarGroup-items"><ul class="sidebar-items">${inner.html}</ul></div></li>`
    }
    anyActive ||= isPage
    const href = prefixRootPath(config, item.link || '/')
    const cls = isPage ? 'BPSidebarItem-link is-active' : 'BPSidebarItem-link'
    return `<li style="--bp-sidebar-depth:${depth}"><a class="${cls}" href="${href}">${item.text}</a></li>`
  }).join('')
  return { html, active: anyActive }
}

/** Which code-block extras are switched on, from `features.codeBlocks`. */
export interface CodeBlockFeatures {
  lineHighlighting: boolean
  lineNumbers: boolean
  diffs: boolean
  errorWarningMarkers: boolean
  /** Render ```email and ```sms fences as the message (see message-previews.ts). */
  messagePreviews?: boolean
}

// Fence-language aliases are a property of the site, and the highlighter is a
// module-level singleton, so they are handed over once as the module loads.
setLanguageAliases((config as BunPressConfig).markdown?.languageAliases)

/** Drawer toggle. Only the doc layout has a sidebar to toggle. */
const HAMBURGER_BUTTON = `<button class="BPNavBarHamburger" type="button" aria-label="Toggle navigation" onclick="toggleSidebar()">
            <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"></path>
            </svg>
          </button>`

/**
 * Opens the stacked nav on narrow viewports. Sits at the end of the bar on the
 * layouts that have no sidebar hamburger to borrow.
 */
const NAV_TOGGLE_BUTTON = `<button class="BPNavToggle" type="button" aria-label="Menu" aria-expanded="false" aria-controls="bp-nav-screen" onclick="toggleNavScreen()">
        <svg class="BPNavToggle-open" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 7h16M4 12h16M4 17h16"></path>
        </svg>
        <svg class="BPNavToggle-close" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 6l12 12M18 6L6 18"></path>
        </svg>
      </button>`

/**
 * Render a shortcut as the hint shown in the nav button, and as the
 * aria-keyshortcuts value screen readers announce.
 */
function formatShortcut(shortcuts: SearchRuntimeConfig['shortcuts']): { hint: string, aria: string } {
  if (!shortcuts.keyboard || !shortcuts.keys.length)
    return { hint: '', aria: '' }

  const label = (combo: SearchRuntimeConfig['shortcuts']['keys'][number], symbols: boolean): string => {
    const parts: string[] = []
    if (combo.ctrl)
      parts.push(symbols ? 'Ctrl' : 'Control')
    if (combo.meta)
      parts.push(symbols ? '⌘' : 'Meta')
    if (combo.alt)
      parts.push(symbols ? '⌥' : 'Alt')
    if (combo.shift)
      parts.push('Shift')
    parts.push(combo.key.length === 1 ? combo.key.toUpperCase() : combo.key)
    return symbols ? parts.join('') : parts.join('+')
  }

  return {
    // One hint only — a button showing every accepted chord is noise.
    hint: label(shortcuts.keys[0], true),
    aria: shortcuts.keys.map(combo => label(combo, false)).join(' '),
  }
}

/**
 * The nav search affordance is a BUTTON, not an input.
 *
 * It looks like a field but opens the search dialog, where the real input
 * lives. A second focusable text input in the bar would be a decoy: typing
 * into it did nothing, which is exactly how the old markup behaved.
 *
 * The shortcut hint is drawn by CSS from `data-hint` rather than written as
 * text. As text it was part of what the button visibly says (its label,
 * then "⌘K") but not of its accessible name (the label alone), and a control
 * whose name does not contain its visible label is one a voice user cannot
 * activate by reading it out (WCAG 2.5.3). `aria-keyshortcuts` already tells
 * assistive technology what the hint tells the eye.
 */
function searchTriggerButton(placeholder: string, shortcuts: SearchRuntimeConfig['shortcuts']): string {
  const { hint, aria } = formatShortcut(shortcuts)
  const label = escapeHtmlAttribute(placeholder)

  return `<button class="BPNavBarSearch" type="button" aria-label="${label}"${aria ? ` aria-keyshortcuts="${escapeHtmlAttribute(aria)}"` : ''}>
            <svg class="BPNavBarSearch-icon" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"></path>
            </svg>
            <span class="BPNavBarSearch-label">${label}</span>
            ${hint ? `<kbd class="BPNavBarSearch-kbd" data-hint="${escapeHtmlAttribute(hint)}" aria-hidden="true"></kbd>` : ''}
          </button>`
}

const SOCIAL_ICONS: Record<string, string> = {
  github: '<path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>',
  twitter: '<path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/>',
  discord: '<path d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.6 12.6 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.74 19.74 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.1 13.1 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.291a.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.009c.12.099.246.198.373.292a.077.077 0 0 1-.006.127 12.3 12.3 0 0 1-1.873.891.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.84 19.84 0 0 0 6.002-3.03.077.077 0 0 0 .032-.056c.5-5.177-.838-9.674-3.549-13.66a.06.06 0 0 0-.031-.028M8.02 15.331c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418m7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418"/>',
  x: '<path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/>',
}

function isDefaultSocialLinks(links?: Array<{ icon: string, link: string }>): boolean {
  const defaults = defaultConfig.themeConfig?.socialLinks
  if (!links || !defaults || links.length !== defaults.length)
    return false
  return links.every((item, i) => item.icon === defaults[i]?.icon && item.link === defaults[i]?.link)
}

function resolveThemeConfig(config: BunPressConfig) {
  const nested = config.markdown?.themeConfig
  const top = config.themeConfig
  const merged = { ...nested, ...top }
  if (nested?.socialLinks !== undefined && isDefaultSocialLinks(top?.socialLinks))
    merged.socialLinks = nested.socialLinks
  return merged
}

/**
 * Render the configured social links.
 *
 * Driven entirely by `themeConfig.socialLinks` — the previous markup hardcoded
 * BunPress's own GitHub repository into the layout, so every site built with
 * it linked back here.
 */
function generateSocialLinks(config: BunPressConfig): string {
  const links = resolveThemeConfig(config).socialLinks ?? []

  return links
    .map(({ icon, link }) => {
      const path = SOCIAL_ICONS[icon?.toLowerCase()]
      const label = icon ? icon.charAt(0).toUpperCase() + icon.slice(1) : 'Link'
      const glyph = path
        ? `<svg fill="currentColor" viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`
        // Unknown icon names still get a usable link rather than an empty box.
        : `<span class="BPSocialLinks-text">${escapeHtmlAttribute(label)}</span>`

      return `<a href="${escapeHtmlAttribute(link)}" target="_blank" rel="noopener external" aria-label="${escapeHtmlAttribute(label)}">${glyph}</a>`
    })
    .join('\n            ')
}

/**
 * Extract headings from HTML content and render the page outline in both of
 * its forms.
 *
 * The fixed aside only has room from 1280px up. Below that it used to be
 * hidden with nothing in its place, so every reader on a laptop, tablet or
 * phone lost in-page navigation entirely — on long reference pages that is
 * the primary way to move around. `inline` is a collapsed disclosure rendered
 * into the content flow for exactly that range; the two are mutually
 * exclusive at the same breakpoint, so only one is ever visible.
 */
async function generatePageOutline(html: string, outlineTitle: string = 'On this page'): Promise<{ aside: string, inline: string }> {
  // An inline [[toc]] widget carries its own "Table of Contents" <h2>. Listing
  // that in the outline is circular — it is chrome, not a section of the page —
  // so drop the widget before collecting headings.
  const withoutTocWidgets = html.replace(/<nav class="table-of-contents[\s\S]*?<\/nav>/g, '')

  // Extract h2, h3, h4, h5, h6 headings from HTML (h1 is typically the page title)
  const headingRegex = /<h([2-6])([^>]*)>(.*?)<\/h\1>/g
  const headings: Array<{ level: number, text: string, id: string }> = []

  let match
  while ((match = headingRegex.exec(withoutTocWidgets)) !== null) {
    const level = Number.parseInt(match[1])
    const attributes = match[2]
    let text = match[3]

    // Remove HTML tags from text
    text = text.replace(/<[^>]*>/g, '')

    // Extract or generate ID
    const idMatch = attributes.match(/id="([^"]*)"/)
    const id = idMatch ? idMatch[1] : text.toLowerCase().replace(/\s+/g, '-').replace(/[^\w-]/g, '')

    headings.push({ level, text, id })
  }

  if (headings.length === 0) {
    return { aside: '', inline: '' }
  }

  // Generate TOC items HTML
  const items = headings.map((heading) => {
    const levelClass = heading.level > 2 ? `level-${heading.level}` : ''
    return `<a href="#${heading.id}" class="${levelClass}">${heading.text}</a>`
  }).join('\n      ')

  return {
    aside: await render('page-toc', { items, title: outlineTitle }),
    inline: await render('page-outline', { items, count: String(headings.length), title: outlineTitle }),
  }
}

/**
 * Add IDs to headings in HTML content
 * Supports custom IDs with {#custom-id} syntax
 */
function addHeadingIds(html: string): string {
  const usedSlugs = new Set<string>()

  return html.replace(/<h([1-6])([^>]*)>(.*?)<\/h\1>/g, (match, level, attributes, text) => {
    // Check if ID already exists
    if (attributes.includes('id=')) {
      const existingId = attributes.match(/\bid=["']([^"']+)["']/)?.[1]
      if (existingId)
        usedSlugs.add(existingId)
      return match
    }

    // Check for custom ID syntax {#custom-id}
    const customIdMatch = text.match(/\s*\{#([\w-]+)\}\s*$/)
    let id: string
    let displayText = text

    if (customIdMatch) {
      // Use custom ID and remove the {#custom-id} from display text
      id = customIdMatch[1]
      displayText = text.replace(/\s*\{#[\w-]+\}\s*$/, '')
    }
    else {
      // Generate ID from text
      const plainText = text.replace(/<[^>]*>/g, '')
      id = generateSlug(plainText)
    }

    id = reserveUniqueSlug(id, usedSlugs)

    return `<h${level}${attributes} id="${id}">${displayText}</h${level}>`
  })
}

/**
 * Prepend a frontmatter `title` (and `description`, as the lead paragraph) to
 * a page that has no `<h1>` of its own. Pages that do are returned as they are.
 */
function withFrontmatterTitle(html: string, frontmatter: Frontmatter): string {
  const title = typeof frontmatter.title === 'string' ? frontmatter.title.trim() : ''
  if (!title || /<h1[\s>]/i.test(html))
    return html
  const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : ''
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<h1>${escape(title)}</h1>${description ? `<p>${escape(description)}</p>` : ''}${html}`
}

/**
 * Pair the page's <h1> with the copy-page control in a flex header row.
 *
 * This is done server-side, inside the content, rather than by moving the
 * control next to the H1 on DOMContentLoaded. The client-side version had
 * three problems: the control popped in after first paint, it was absent
 * entirely for readers without JS, and — because it ended up inside .BPDoc,
 * whose innerHTML the SPA router replaces wholesale — it disappeared for good
 * after the first client-side navigation.
 *
 * Pages with no <h1> get the content back untouched: there is nothing to
 * anchor the control to, and floating it alone above the body reads as chrome
 * belonging to whatever follows it.
 */
const OUTLINE_SLOT = '<!--bp-outline-slot-->'

function attachPageHeader(html: string, copyPageHtml: string, inlineOutline = '', breadcrumbHtml = ''): string {
  if (!copyPageHtml && !inlineOutline && !breadcrumbHtml)
    return html

  let matched = false

  // Non-global regex: only the page's first h1 is the page title.
  const withHeader = html.replace(
    /<h1(?:\s[^>]*)?>[\s\S]*?<\/h1>/,
    (match) => {
      matched = true
      return `<div class="bp-page-header${breadcrumbHtml ? ' has-breadcrumb' : ''}">${breadcrumbHtml}${match}${copyPageHtml}</div>${OUTLINE_SLOT}`
    },
  )

  if (matched) {
    // With a breadcrumb (the bun theme) the paragraph under the title is its
    // lead and stays with it, so the outline follows the lead instead.
    const slot = withHeader.indexOf(OUTLINE_SLOT)
    const rest = withHeader.slice(slot + OUTLINE_SLOT.length)
    const lead = breadcrumbHtml ? /^\s*<p(?:\s[^>]*)?>[\s\S]*?<\/p>/.exec(rest) : null
    return lead
      ? `${withHeader.slice(0, slot)}${lead[0]}${inlineOutline}${rest.slice(lead[0].length)}`
      : `${withHeader.slice(0, slot)}${inlineOutline}${rest}`
  }

  // No h1 to anchor to. The outline still belongs at the top of the page, but
  // the copy control does not — alone above the body it reads as chrome for
  // whatever follows it.
  return `${inlineOutline}${html}`
}

/**
 * Inject the SPA router script before </body> in rendered HTML.
 * Done post-render to avoid stx's template pipeline consuming the script.
 */
function injectSPARouter(html: string, basePath = ''): string {
  const script = generateSPARouterScript(basePath)
  const idx = html.lastIndexOf('</body>')
  if (idx === -1) return html + script
  return html.slice(0, idx) + script + html.slice(idx)
}

// stx 0.2.40+ sanitizes <script> tags from {!! ... !!} output, so layout
// templates can't carry them through. Inject script blocks straight into the
// HTML after rendering to bypass the sanitizer.
function injectScripts(html: string, scripts: string): string {
  if (!scripts) return html
  const idx = html.lastIndexOf('</body>')
  if (idx === -1) return html + scripts
  return html.slice(0, idx) + scripts + html.slice(idx)
}

/**
 * The reader's stored light/dark choice, applied before the first paint.
 *
 * The theme script that owns the toggle is injected before `</body>`, which on
 * a page of any length is tens of thousands of bytes after the browser has
 * already painted: a reader who has chosen dark watched every page load start
 * white and then turn. The media query added beside the dark palette covers
 * the OS preference with no script at all, so what is left for this one is the
 * case CSS cannot answer - a stored choice that disagrees with the machine -
 * and it has to run in the head, blocking, to answer it in time.
 *
 * `data-bp-theme` is the handshake: it records that script has decided, which
 * is what stands the media query down. Deliberately tiny, deliberately
 * wrapped - a throwing head script would block the rest of the document.
 */
const THEME_BOOTSTRAP = `<script>try{var m=document.documentElement.getAttribute('data-theme-mode');if(m!=='dark'&&m!=='light'){var t=localStorage.getItem('bunpress-theme');if(t==='dark'||t==='light'){document.documentElement.setAttribute('data-bp-theme',t);if(t==='dark')document.documentElement.classList.add('dark');else document.documentElement.classList.remove('dark')}}}catch(e){}</script>`

function injectThemeBootstrap(html: string): string {
  const idx = html.indexOf('</head>')
  if (idx === -1) return html
  return html.slice(0, idx) + THEME_BOOTSTRAP + html.slice(idx)
}

/**
 * Generate a lightweight SPA router for VitePress-style client-side navigation.
 * Intercepts internal link clicks, fetches pages, swaps content, and handles
 * browser back/forward. No framework dependencies.
 */
function generateSPARouterScript(basePath = ''): string {
  return `<script data-bp-router="1">
(function(){
  // The site's mount point ('/docs'). Links are written with it; the page can
  // be reached without it (the dev server answers both), so paths are compared
  // with it taken off.
  var basePath = ${JSON.stringify(basePath)};
  function sitePath(p) {
    return basePath && (p === basePath || p.indexOf(basePath + '/') === 0) ? (p.slice(basePath.length) || '/') : p;
  }
  if (history.scrollRestoration) history.scrollRestoration = 'manual';

  var cache = Object.create(null);
  var parser = new DOMParser();
  var scrollPositions = Object.create(null);
  var historyIndex = (history.state && typeof history.state.idx === 'number') ? history.state.idx : 0;
  var lastPathname = location.pathname;
  var lastSearch = location.search;

  // Wrap pushState/replaceState so any caller (incl. inline scripts) gets a tracked idx
  var origPush = history.pushState.bind(history);
  var origReplace = history.replaceState.bind(history);
  history.pushState = function(state, title, url) {
    state = state || {};
    if (typeof state.idx !== 'number') {
      historyIndex++;
      state.idx = historyIndex;
    } else {
      historyIndex = state.idx;
    }
    return origPush(state, title, url);
  };
  history.replaceState = function(state, title, url) {
    state = state || {};
    if (typeof state.idx !== 'number') state.idx = historyIndex;
    else historyIndex = state.idx;
    return origReplace(state, title, url);
  };
  if (!history.state || typeof history.state.idx !== 'number') {
    origReplace({ idx: historyIndex }, '', location.href);
  }

  function getScroller() {
    var el = document.querySelector('.BPContent');
    if (el) {
      var cs = getComputedStyle(el);
      if (cs.position === 'fixed' && (cs.overflowY === 'auto' || cs.overflowY === 'scroll')) {
        return el;
      }
    }
    return window;
  }

  function readScroll() {
    var s = getScroller();
    return s === window ? window.scrollY : s.scrollTop;
  }

  function applyScroll(y) {
    var s = getScroller();
    if (s === window) window.scrollTo(0, y);
    else s.scrollTop = y;
  }

  function saveScroll() {
    scrollPositions[historyIndex] = readScroll();
  }

  function isInternalNavigable(u) {
    return u.origin === location.origin
      && (!basePath || u.pathname === basePath || u.pathname.indexOf(basePath + '/') === 0)
      && !u.pathname.match(/\\.[a-z]+$/i);
  }

  function updateActiveLinks() {
    var path = sitePath(location.pathname);
    document.querySelectorAll('a.is-active').forEach(function(a) {
      a.classList.remove('is-active');
    });
    document.querySelectorAll('a[href]').forEach(function(a) {
      var href = a.getAttribute('href');
      if (!href || href.startsWith('#')) return;
      var u;
      try { u = new URL(href, location.origin); } catch(_) { return; }
      if (u.origin !== location.origin) return;
      var p = sitePath(u.pathname);
      // eslint-disable-next-line general/prefer-template -- inner JS string; template literals would clash with the outer TS template
      if (p === path || (p !== '/' && (path === p || path.startsWith(p + '/')))) {
        a.classList.add('is-active');
      }
    });
  }

  function executeScripts(root) {
    if (!root) return;
    root.querySelectorAll('script').forEach(function(s) {
      if (s.dataset && s.dataset.bpRouter) return;
      var ns = document.createElement('script');
      for (var i = 0; i < s.attributes.length; i++) {
        var attr = s.attributes[i];
        ns.setAttribute(attr.name, attr.value);
      }
      if (!s.src) ns.textContent = s.textContent;
      s.parentNode.replaceChild(ns, s);
    });
  }

  function scrollToHash(hash) {
    if (!hash) return false;
    var id;
    try { id = decodeURIComponent(hash.slice(1)); } catch(_) { id = hash.slice(1); }
    if (!id) return false;
    var el = document.getElementById(id);
    if (!el) {
      try { el = document.querySelector('[name="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]'); } catch(_) {}
    }
    if (el) {
      el.scrollIntoView({ behavior: 'auto', block: 'start' });
      return true;
    }
    return false;
  }

  function detectLayout(root) {
    if (root.querySelector('.BPHome')) return 'home';
    if (root.querySelector('.BPContent--doc') || root.querySelector('.BPSidebar')) return 'doc';
    if (root.querySelector('.BPContent--page') || root.querySelector('.BPPage')) return 'page';
    return 'page';
  }

  async function navigate(href, opts) {
    opts = opts || {};
    var target = new URL(href, location.origin);
    if (!isInternalNavigable(target)) {
      location.href = target.href;
      return;
    }
    var key = target.pathname + target.search;

    if (opts.push) {
      saveScroll();
      history.pushState({}, '', target.pathname + target.search + target.hash);
    }

    var html = cache[key];
    if (!html) {
      try {
        var res = await fetch(key, { headers: { 'X-BP-SPA': '1' } });
        if (!res.ok) {
          // 404 / 5xx — fall through to a real navigation so the browser shows the actual error page
          location.href = target.href;
          return;
        }
        html = await res.text();
        cache[key] = html;
      } catch(_) {
        location.href = target.href;
        return;
      }
    }

    var doc = parser.parseFromString(html, 'text/html');

    var newTitle = doc.querySelector('title');
    if (newTitle) document.title = newTitle.textContent;

    // Sync description, og:*, twitter:* meta tags
    doc.querySelectorAll('meta[name="description"], meta[property^="og:"], meta[name^="twitter:"]').forEach(function(nm) {
      var sel;
      if (nm.getAttribute('property')) sel = 'meta[property="' + nm.getAttribute('property') + '"]';
      else sel = 'meta[name="' + nm.getAttribute('name') + '"]';
      var existing = document.querySelector(sel);
      if (existing) existing.setAttribute('content', nm.getAttribute('content') || '');
      else document.head.appendChild(nm.cloneNode(true));
    });
    var newCanonical = doc.querySelector('link[rel="canonical"]');
    var curCanonical = document.querySelector('link[rel="canonical"]');
    if (newCanonical && curCanonical) curCanonical.setAttribute('href', newCanonical.getAttribute('href') || '');
    else if (newCanonical && !curCanonical) document.head.appendChild(newCanonical.cloneNode(true));

    // Let STX retain the outgoing page's cleanup callbacks before incoming
    // scripts register theirs. The docs router owns this content swap.
    if (window.stx && typeof window.stx._beginSwap === 'function') {
      window.stx._beginSwap();
    }

    var curLayout = detectLayout(document);
    var newLayout = detectLayout(doc);

    if (curLayout !== newLayout) {
      document.body.innerHTML = doc.body.innerHTML;
      executeScripts(document.body);
    } else if (curLayout === 'home') {
      var newHome = doc.querySelector('.BPHome');
      var curHome = document.querySelector('.BPHome');
      if (newHome && curHome) {
        curHome.innerHTML = newHome.innerHTML;
        executeScripts(curHome);
      }
    } else if (curLayout === 'doc') {
      var newMain = doc.querySelector('.BPDoc');
      var curMain = document.querySelector('.BPDoc');
      if (newMain && curMain) {
        curMain.innerHTML = newMain.innerHTML;
        executeScripts(curMain);
      }
      var newSidebar = doc.querySelector('.BPSidebar');
      var curSidebar = document.querySelector('.BPSidebar');
      if (newSidebar && curSidebar) {
        curSidebar.innerHTML = newSidebar.innerHTML;
        executeScripts(curSidebar);
      }
      var newAside = doc.querySelector('.BPDocAside');
      var curAside = document.querySelector('.BPDocAside');
      if (newAside && curAside) {
        curAside.innerHTML = newAside.innerHTML;
        executeScripts(curAside);
      }
    } else {
      // page layout
      var newPage = doc.querySelector('.BPPage') || doc.querySelector('.BPContent');
      var curPage = document.querySelector('.BPPage') || document.querySelector('.BPContent');
      if (newPage && curPage) {
        curPage.innerHTML = newPage.innerHTML;
        executeScripts(curPage);
      }
    }

    var newStyles = doc.querySelectorAll('style[data-crosswind]');
    if (newStyles.length) {
      document.querySelectorAll('style[data-crosswind]').forEach(function(s) { s.remove(); });
      newStyles.forEach(function(s) { document.head.appendChild(s.cloneNode(true)); });
    }

    // Component styles live in the head now (hoistComponentStyles), so they
    // no longer travel with the markup swapped above. A page reached by
    // navigation may use a component this document has never rendered: its
    // styles are added here. Nothing is removed - a block for a component
    // that is no longer on screen matches nothing and costs nothing.
    var haveStyles = {};
    document.querySelectorAll('style[${HOISTED_STYLE_ATTRIBUTE}]').forEach(function(s) { haveStyles[s.textContent] = true; });
    doc.querySelectorAll('style[${HOISTED_STYLE_ATTRIBUTE}]').forEach(function(s) {
      if (haveStyles[s.textContent]) return;
      haveStyles[s.textContent] = true;
      document.head.appendChild(s.cloneNode(true));
    });

    lastPathname = target.pathname;
    lastSearch = target.search;
    updateActiveLinks();

    // Swapping .BPDoc's innerHTML discards every element a DOMContentLoaded
    // handler had added to it (code copy buttons, for one). Announce the swap
    // so those enhancements can re-apply — DOMContentLoaded fires only once.
    document.dispatchEvent(new CustomEvent('bp:navigated', { detail: { path: target.pathname } }));
    // Compiled STX examples must bind the new DOM after their setup scripts run.
    window.dispatchEvent(new CustomEvent('stx:load'));

    if (typeof opts.restoreScroll === 'number') {
      applyScroll(opts.restoreScroll);
    } else if (target.hash) {
      if (!scrollToHash(target.hash)) {
        requestAnimationFrame(function(){ scrollToHash(target.hash); });
      }
    } else {
      applyScroll(0);
    }
  }

  document.addEventListener('click', function(e) {
    if (e.defaultPrevented) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    var a = e.target.closest('a[href]');
    if (!a) return;
    if (a.target && a.target !== '_self') return;
    if (a.hasAttribute('download')) return;
    var rel = a.getAttribute('rel') || '';
    if (/\\bexternal\\b/.test(rel)) return;
    var href = a.getAttribute('href');
    if (!href || href.startsWith('#')) return;
    var u;
    try { u = new URL(href, location.origin); } catch(_) { return; }
    if (!isInternalNavigable(u)) return;

    e.preventDefault();

    if (u.pathname === location.pathname && u.search === location.search) {
      // Same page; update hash + scroll without re-render
      saveScroll();
      if (u.hash) {
        history.pushState({}, '', u.pathname + u.search + u.hash);
        scrollToHash(u.hash);
      } else {
        history.pushState({}, '', u.pathname + u.search);
        applyScroll(0);
      }
      lastPathname = u.pathname;
      lastSearch = u.search;
      return;
    }
    navigate(u.href, { push: true });
  });

  window.addEventListener('popstate', function(e) {
    var newIdx = (e.state && typeof e.state.idx === 'number') ? e.state.idx : historyIndex;
    var savedScroll = scrollPositions[newIdx];
    saveScroll(); // capture scroll for the page being left, under the *current* historyIndex
    historyIndex = newIdx;

    if (location.pathname === lastPathname && location.search === lastSearch) {
      // Hash-only or no-op change — skip re-render
      if (typeof savedScroll === 'number') applyScroll(savedScroll);
      else if (location.hash) { if (!scrollToHash(location.hash)) applyScroll(0); }
      else applyScroll(0);
      return;
    }
    navigate(location.href, { push: false, restoreScroll: typeof savedScroll === 'number' ? savedScroll : 0 });
  });

  document.addEventListener('mouseover', function(e) {
    var a = e.target.closest('a[href]');
    if (!a) return;
    var href = a.getAttribute('href');
    if (!href || href.startsWith('#')) return;
    var u;
    try { u = new URL(href, location.origin); } catch(_) { return; }
    if (!isInternalNavigable(u)) return;
    var key = u.pathname + u.search;
    if (cache[key]) return;
    fetch(key).then(function(r){ return r.ok ? r.text() : null; }).then(function(h){ if (h) cache[key] = h; }).catch(function(){});
  });

  window.addEventListener('beforeunload', saveScroll);

  updateActiveLinks();
})();
<` + `/script>`
}

const NAV_CHEVRON = `<svg class="chevron" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path>
</svg>`

/** Resolve the configured nav, whichever of the three shapes it was written in. */
function resolveNavConfig(config: BunPressConfig): NavItem[] {
  return (config.themeConfig?.nav || config.markdown?.nav || config.nav || []) as NavItem[]
}

/**
 * A dropdown becomes a mega panel when its content needs the room: explicit
 * `mega`, per-item descriptions, or children nested into groups. A plain list
 * of links stays the compact flyout, so existing configs render unchanged.
 */
function isMegaMenu(item: NavItem): boolean {
  if (typeof item.mega === 'boolean')
    return item.mega
  return (item.items ?? []).some(sub => !!sub.description || (sub.items?.length ?? 0) > 0)
}

/**
 * Normalize a mega item's children into columns. Authors can either nest one
 * level (each child is a titled group) or write a flat list, which becomes a
 * single untitled group.
 */
function megaGroups(item: NavItem): { text?: string, items: NavItem[] }[] {
  const children = item.items ?? []
  const grouped = children.filter(sub => (sub.items?.length ?? 0) > 0)
  if (grouped.length === 0)
    return [{ items: children }]

  // A mixed list (some groups, some loose links) keeps the loose links
  // together in a leading column rather than dropping them.
  const loose = children.filter(sub => (sub.items?.length ?? 0) === 0)
  const columns = grouped.map(group => ({ text: group.text, items: group.items ?? [] }))
  return loose.length > 0 ? [{ items: loose }, ...columns] : columns
}

/**
 * Generate navigation HTML from BunPress config
 * Supports VitePress-style (themeConfig.nav), markdown.nav, and legacy
 * top-level nav formats.
 */
function generateNav(config: BunPressConfig, currentPath: string = ''): string {
  const navConfig = resolveNavConfig(config)

  if (navConfig.length === 0) {
    return ''
  }

  const fixNavLink = (link: string | undefined): string => {
    return prefixRootPath(config, link || '/')
  }

  const isActive = (item: NavItem): boolean => isNavItemActive(item, currentPath)

  /** Any descendant matching marks the whole top-level entry active. */
  const isBranchActive = (item: NavItem): boolean =>
    isActive(item) || (item.items ?? []).some(sub => isBranchActive(sub))

  const megaItem = (sub: NavItem): string => {
    const icon = sub.icon ? `<span class="BPMega-item-icon" aria-hidden="true">${sub.icon}</span>` : ''
    const desc = sub.description ? `<span class="BPMega-item-desc">${sub.description}</span>` : ''
    const active = isActive(sub) ? ' is-active' : ''
    return `<a class="BPMega-item${active}" href="${escapeHtmlAttribute(fixNavLink(sub.link))}">
            ${icon}
            <span class="BPMega-item-body">
              <span class="BPMega-item-title">${sub.text}</span>
              ${desc}
            </span>
          </a>`
  }

  const megaPanel = (item: NavItem): string => {
    const groups = megaGroups(item)
    // Author-set column count wins; otherwise one column per group, capped so
    // a six-group menu wraps instead of shrinking every column to nothing.
    const columns = Math.max(1, Math.min(item.columns ?? groups.length, 4))
    const body = groups.map((group) => {
      const title = group.text ? `<p class="BPMega-group-title">${group.text}</p>` : ''
      return `<div class="BPMega-group">
          ${title}
          ${group.items.map(megaItem).join('\n          ')}
        </div>`
    }).join('\n        ')

    const footer = item.footer
      ? `<div class="BPMega-footer">
          ${item.footer.note ? `<span class="BPMega-footer-note">${item.footer.note}</span>` : ''}
          <a class="BPMega-footer-link" href="${escapeHtmlAttribute(fixNavLink(item.footer.link))}">${item.footer.text}</a>
        </div>`
      : ''

    return `<div class="BPMega BPNavBarMenu-group-items" style="--bp-mega-columns:${columns}">
        <div class="BPMega-columns">
        ${body}
        </div>
        ${footer}
      </div>`
  }

  const flyoutPanel = (item: NavItem): string =>
    `<div class="BPNavBarMenu-group-items">
          ${(item.items ?? []).map(sub =>
            `<a href="${escapeHtmlAttribute(fixNavLink(sub.link))}"${isActive(sub) ? ' class="is-active"' : ''}>${sub.text}</a>`,
          ).join('')}
        </div>`

  const links = navConfig.map((item) => {
    if (item.items && item.items.length > 0) {
      const mega = isMegaMenu(item)
      const groupActive = isBranchActive(item) ? ' is-active' : ''
      return `<div class="BPNavBarMenu-group${mega ? ' is-mega' : ''}${groupActive}">
        <button class="BPNavBarMenu-group-button" type="button" aria-expanded="false" aria-haspopup="true">
          <span>${item.text}</span>
          ${NAV_CHEVRON}
        </button>
        ${mega ? megaPanel(item) : flyoutPanel(item)}
      </div>`
    }
    const activeClass = isActive(item) ? ' is-active' : ''
    return `<a class="BPNavBarMenu-link${activeClass}" href="${escapeHtmlAttribute(fixNavLink(item.link))}">${item.text}</a>`
  }).join('')

  return links
}

/**
 * A nav entry is active when its `activeMatch` regex matches the current
 * path. Without it a top-level "Guide" link pointing at `/install` only
 * highlights on that exact page, never on the rest of the section.
 */
function isNavItemActive(item: NavItem, currentPath: string): boolean {
  if (item.activeMatch) {
    try {
      return new RegExp(item.activeMatch).test(currentPath)
    }
    catch {
      // A malformed pattern should not break the whole nav.
      return false
    }
  }
  if (!item.link)
    return false
  const link = item.link.split('#')[0].replace(/\/$/, '')
  return link !== '' && link !== '/' && (currentPath === link || currentPath.startsWith(`${link}/`))
}

/**
 * The stacked nav for narrow viewports. The desktop bar hides its links below
 * 960px, which on the home and page layouts (no sidebar, no hamburger) left
 * phones with no site navigation at all. This renders the same tree as a
 * disclosure panel behind the menu button in the nav bar.
 */
function generateNavScreen(config: BunPressConfig, currentPath: string = ''): string {
  const navConfig = resolveNavConfig(config)
  if (navConfig.length === 0)
    return ''

  const fixNavLink = (link: string | undefined): string => prefixRootPath(config, link || '/')
  const isActive = (item: NavItem): boolean => isNavItemActive(item, currentPath)

  const leaf = (item: NavItem, cls: string): string =>
    `<a class="${cls}${isActive(item) ? ' is-active' : ''}" href="${escapeHtmlAttribute(fixNavLink(item.link))}">${item.text}</a>`

  const sections = navConfig.map((item) => {
    if (!item.items || item.items.length === 0)
      return `<div class="BPNavScreen-section">${leaf(item, 'BPNavScreen-link')}</div>`

    const groups = isMegaMenu(item) ? megaGroups(item) : [{ items: item.items }]
    const body = groups.map((group) => {
      const title = group.text ? `<p class="BPNavScreen-subtitle">${group.text}</p>` : ''
      return `${title}${group.items.map(sub => leaf(sub, 'BPNavScreen-link')).join('')}`
    }).join('')

    // <details> gives keyboard support, screen-reader semantics, and
    // open/close state without a line of JavaScript.
    return `<details class="BPNavScreen-section"${(item.items ?? []).some(sub => isActive(sub)) ? ' open' : ''}>
      <summary class="BPNavScreen-summary">${item.text}${NAV_CHEVRON}</summary>
      <div class="BPNavScreen-items">${body}</div>
    </details>`
  }).join('')

  return `<div class="BPNavScreen" id="bp-nav-screen" hidden>
    <nav class="BPNavScreen-nav" aria-label="Site">${sections}</nav>
  </div>`
}

export function stripConfiguredBasePath(config: BunPressConfig, pathname: string): string {
  const basePath = getConfiguredBasePath(config)
  if (!basePath)
    return pathname

  if (pathname === basePath || pathname.startsWith(`${basePath}/`))
    return pathname.slice(basePath.length) || '/'

  return pathname
}

function prefixRootPath(config: BunPressConfig, value: string): string {
  const basePath = getConfiguredBasePath(config)
  if (!basePath || !value.startsWith('/') || value.startsWith('//')) {
    return value
  }

  if (value === basePath || value.startsWith(`${basePath}/`)) {
    return value
  }

  return value === '/' ? `${basePath}/` : `${basePath}${value}`
}

function prefixRootRelativeAttributes(html: string, config: BunPressConfig): string {
  return html.replace(/\b(href|src|poster|action)="(\/[^"]*)"/g, (match, attribute, value) => {
    const prefixed = prefixRootPath(config, value)
    return prefixed === value ? match : `${attribute}="${prefixed}"`
  })
}

/**
 * The public path for a page, as a canonical URL / og:url / JSON-LD id.
 *
 * A directory index is addressed by its directory, so the `/index` suffix is
 * dropped: `/index` is `/`, and `/docs/index` is `/docs`. Only the root case
 * was handled before, so every nested section index advertised a canonical URL
 * (`/docs/index`) that no link on the site pointed at, splitting it from the
 * `/docs` the sitemap listed and crawlers actually followed.
 */
function publicPath(currentPath: string): string {
  if (currentPath === '/index') return '/'
  return currentPath.endsWith('/index') ? currentPath.slice(0, -'/index'.length) : currentPath
}

/**
 * Generate canonical URL for the current page
 */
function generateCanonicalUrl(config: BunPressConfig, currentPath: string, override?: string): string {
  // An explicit `canonical:` is used verbatim — it is how a page points at a
  // copy of itself that lives somewhere else entirely.
  if (override)
    return `<link rel="canonical" href="${escapeHtmlAttribute(override)}">`

  const cleanBaseUrl = siteUrl(config)
  if (!cleanBaseUrl) {
    return ''
  }

  const cleanPath = publicPath(currentPath)
  return `<link rel="canonical" href="${cleanBaseUrl}${cleanPath}">`
}

/**
 * Generate Open Graph meta tags
 */
function generateOpenGraphTags(
  title: string,
  description: string,
  config: BunPressConfig,
  currentPath: string,
  pageImage?: string,
): string {
  const cleanBaseUrl = siteUrl(config)
  if (!cleanBaseUrl) {
    return ''
  }

  const cleanPath = publicPath(currentPath)
  const url = `${cleanBaseUrl}${cleanPath}`

  const siteName = config.title || config.markdown?.title || title
  // A page's own `image:` beats the site-wide default, so link previews show
  // the page rather than the same banner everywhere.
  const ogImage = pageImage || config.markdown?.meta?.['og:image'] || config.markdown?.meta?.ogImage

  const tags = [
    `<meta property="og:type" content="website">`,
    `<meta property="og:url" content="${url}">`,
    `<meta property="og:title" content="${escapeHtmlAttribute(title)}">`,
    `<meta property="og:description" content="${escapeHtmlAttribute(description)}">`,
    `<meta property="og:site_name" content="${escapeHtmlAttribute(siteName)}">`,
  ]

  if (ogImage) {
    tags.push(`<meta property="og:image" content="${ogImage}">`)

    /*
     * The card's shape, when the site has declared it.
     *
     * A scraper that has not fetched the image yet - or cannot - has nothing
     * to reserve layout with, so it either draws a small thumbnail or leaves
     * the slot empty until the fetch lands. These four keys were dropped on
     * the floor: `basicMeta` filters everything starting with `og:` out of the
     * arbitrary meta block on the assumption this function handles it, and
     * this function only ever handled `og:image` itself. Declaring
     * `og:image:width` in config produced no tag and no complaint.
     */
    const meta = config.markdown?.meta ?? {}
    for (const key of ['og:image:width', 'og:image:height', 'og:image:type', 'og:image:alt'] as const) {
      const value = meta[key]
      if (value !== undefined && value !== null && value !== '')
        tags.push(`<meta property="${key}" content="${value}">`)
    }
  }

  return tags.join('\n  ')
}

/**
 * Generate Twitter Card meta tags
 */
function generateTwitterCardTags(
  title: string,
  description: string,
  config: BunPressConfig,
  pageImage?: string,
): string {
  const twitterCard = config.markdown?.meta?.['twitter:card'] || config.markdown?.meta?.twitterCard || 'summary'
  const twitterSite = config.markdown?.meta?.['twitter:site'] || config.markdown?.meta?.twitterSite
  /*
   * The Open Graph image is the last fallback.
   *
   * A site that declares `og:image` and nothing else got a Twitter card with
   * no image on it. X does fall back to `og:image` itself, so this was not
   * visibly broken there - but the tags are read by more than X, and a site
   * that has said which image represents it should not have to say it twice
   * to be believed.
   */
  const twitterImage = pageImage
    || config.markdown?.meta?.['twitter:image']
    || config.markdown?.meta?.twitterImage
    || config.markdown?.meta?.['og:image']
    || config.markdown?.meta?.ogImage

  const tags = [
    `<meta name="twitter:card" content="${twitterCard}">`,
    `<meta name="twitter:title" content="${escapeHtmlAttribute(title)}">`,
    `<meta name="twitter:description" content="${escapeHtmlAttribute(description)}">`,
  ]

  if (twitterSite) {
    tags.push(`<meta name="twitter:site" content="${twitterSite}">`)
  }

  if (twitterImage) {
    tags.push(`<meta name="twitter:image" content="${twitterImage}">`)

    // Dropped for the same reason `og:image:alt` was: `basicMeta` filters
    // `twitter:` keys out and this function did not pick them up.
    const alt = config.markdown?.meta?.['twitter:image:alt'] ?? config.markdown?.meta?.['og:image:alt']
    if (alt !== undefined && alt !== null && alt !== '')
      tags.push(`<meta name="twitter:image:alt" content="${alt}">`)
  }

  return tags.join('\n  ')
}

/**
 * Generate JSON-LD structured data
 */
function generateStructuredData(
  title: string,
  description: string,
  config: BunPressConfig,
  currentPath: string,
): string {
  const cleanBaseUrl = siteUrl(config)
  if (!cleanBaseUrl) {
    return ''
  }

  const cleanPath = publicPath(currentPath)
  const url = `${cleanBaseUrl}${cleanPath}`

  // WebSite schema for home page
  if (cleanPath === '/') {
    const websiteSchema = {
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      'name': config.title || config.markdown?.title || title,
      'description': description,
      'url': cleanBaseUrl,
    }

    return `<script type="application/ld+json">\n${JSON.stringify(websiteSchema, null, 2)}\n</script>`
  }

  // Article schema for content pages
  const articleSchema = {
    '@context': 'https://schema.org',
    '@type': 'TechArticle',
    'headline': title,
    'description': description,
    'url': url,
  }

  // Add breadcrumb schema
  const pathParts = cleanPath.split('/').filter(Boolean)
  const breadcrumbItems = pathParts.map((part, index) => {
    const position = index + 1
    const itemUrl = `${cleanBaseUrl}/${pathParts.slice(0, position).join('/')}`
    return {
      '@type': 'ListItem',
      'position': position,
      'name': part.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase()),
      'item': itemUrl,
    }
  })

  if (breadcrumbItems.length > 0) {
    const breadcrumbSchema = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      'itemListElement': breadcrumbItems,
    }

    return `<script type="application/ld+json">\n${JSON.stringify(articleSchema, null, 2)}\n</script>\n<script type="application/ld+json">\n${JSON.stringify(breadcrumbSchema, null, 2)}\n</script>`
  }

  return `<script type="application/ld+json">\n${JSON.stringify(articleSchema, null, 2)}\n</script>`
}

/**
 * Build web-font markup from `config.fonts`: `<link>` tags (preconnect +
 * Google Fonts stylesheet) for the document head, and raw `@font-face` CSS for
 * self-hosted fonts. Returns empty strings when no fonts are configured.
 */
/**
 * The faces the bun theme is drawn in: Archivo, condensed and heavy, for the
 * headings, and Martian Mono for code and labels. Both are on Google Fonts
 * with the width axes the theme asks for. A site that sets `fonts` itself
 * keeps exactly what it set.
 */
export const BUN_THEME_FONTS: string[] = ['Archivo:wdth,wght@62..100,700..900', 'Martian Mono:wdth,wght@87.5..100,400..600']

function generateFontTags(config: BunPressConfig): { fontLinks: string, fontFaceCss: string } {
  const fonts = config.fonts ?? (config.theme === 'bun' ? { google: BUN_THEME_FONTS } : undefined)
  if (!fonts)
    return { fontLinks: '', fontFaceCss: '' }

  const links: string[] = []
  const google = fonts.google?.filter(Boolean) ?? []
  if (google.length > 0) {
    if (fonts.preconnect !== false) {
      links.push('<link rel="preconnect" href="https://fonts.googleapis.com">')
      links.push('<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>')
    }
    const families = google.map(family => `family=${family.trim().replace(/\s+/g, '+')}`).join('&')
    const display = fonts.display ?? 'swap'
    links.push(`<link href="https://fonts.googleapis.com/css2?${families}&display=${display}" rel="stylesheet">`)
  }

  const fontFaceCss = (fonts.faces ?? []).map(face => face.trim()).filter(Boolean).join('\n')

  return { fontLinks: links.join('\n  '), fontFaceCss }
}

/**
 * Translate `themeConfig` into CSS the theme actually reads.
 *
 * `colors`, `fonts`, `cssVars` and `css` were all typed and documented but
 * never read by anything, so setting a brand colour changed nothing. Each maps
 * onto the `--bp-*` variables the stylesheet already keys off, emitted after
 * the theme so it overrides rather than fights it.
 *
 * `markdown.themeConfig` is read as well, the same way `search` is. The type
 * has always allowed both, and the config that ships with Stacks nests it
 * under `markdown`, so reading only the top-level one made a whole themed
 * palette a silent no-op in exactly the projects most likely to set one.
 *
 * Merged per key with the top-level form winning, rather than `top ?? nested`:
 * the default config always supplies a top-level `themeConfig` (it carries the
 * project's own social links), so a coalesce can never reach the nested one
 * and the fallback would do nothing at all.
 */
function generateThemeOverrideCss(config: BunPressConfig): string {
  const theme = resolveThemeConfig(config)

  const vars: string[] = []
  const set = (name: string, value?: string): void => {
    if (value)
      vars.push(`  ${name}: ${value};`)
  }

  const colors = theme.colors ?? {}
  // Brand colours drive links, active nav, rails and buttons. The 2/3 steps
  // are hover/active shades; without them a custom primary would revert to the
  // default indigo the moment you moused over a link.
  set('--bp-c-brand-1', colors.primary)
  set('--bp-c-brand-2', colors.secondary || colors.primary)
  set('--bp-c-brand-3', colors.accent || colors.secondary || colors.primary)
  set('--bp-c-bg', colors.background)
  set('--bp-c-bg-alt', colors.surface)
  set('--bp-c-bg-soft', colors.surface)
  set('--bp-c-text-1', colors.text)
  set('--bp-c-text-2', colors.muted)

  const fonts = theme.fonts ?? {}
  set('--bp-font-family-base', fonts.body)
  set('--bp-font-family-mono', fonts.mono)

  for (const [name, value] of Object.entries(theme.cssVars ?? {})) {
    // Accept both `--custom` and `custom`, since the docs show the bare form.
    set(name.startsWith('--') ? name : `--${name}`, value)
  }

  const blocks: string[] = []
  if (vars.length)
    blocks.push(`:root {\n${vars.join('\n')}\n}`)

  // A heading font is not a theme variable — the base stylesheet has no hook
  // for it — so it is applied directly to the elements it names.
  if (fonts.heading) {
    blocks.push(`.bp-doc h1,\n.bp-doc h2,\n.bp-doc h3,\n.bp-doc h4,\n.bp-doc h5,\n.bp-doc h6,\n.BPHero-text {\n  font-family: ${fonts.heading};\n}`)
  }

  if (theme.css)
    blocks.push(theme.css)

  return blocks.join('\n\n')
}

/**
 * Everything about a page that belongs in <head>, resolved from its
 * frontmatter with sensible fallbacks.
 *
 * Frontmatter wins, then the page's own <h1>, then the site defaults. The h1
 * fallback matters most: almost no docs page carries a `title:` key, and
 * without it every page inherits the site title verbatim.
 */
function resolvePageMeta(
  frontmatter: Frontmatter,
  html: string,
  siteTitle: string,
  config: BunPressConfig,
): {
    documentTitle: string
    pageTitle: string
    description: string
    image?: string
    canonical?: string
    extraTags: string
  } {
  const headingMatch = html.match(/<h1(?:\s[^>]*)?>([\s\S]*?)<\/h1>/)
  const headingText = headingMatch
    ? decodeHtmlEntities(headingMatch[1].replace(/<[^>]+>/g, '')).trim()
    : ''

  const pageTitle = (typeof frontmatter.title === 'string' && frontmatter.title.trim())
    || headingText
    || siteTitle

  // `Page | Site`, but never `Site | Site` on the landing page, however it is capitalized.
  const documentTitle = pageTitle && pageTitle.toLowerCase() !== siteTitle.toLowerCase()
    ? `${pageTitle} | ${siteTitle}`
    : siteTitle

  const description = (typeof frontmatter.description === 'string' && frontmatter.description.trim())
    || config.description
    || config.markdown?.meta?.description
    || 'Documentation built with BunPress'

  const tags: string[] = []
  const push = (tag: string): void => {
    tags.push(tag)
  }

  // `keywords` may be written as a list or a comma-separated string.
  const keywords = frontmatter.keywords
  if (keywords) {
    const value = Array.isArray(keywords) ? keywords.join(', ') : String(keywords)
    if (value.trim())
      push(`<meta name="keywords" content="${escapeHtmlAttribute(value)}">`)
  }

  if (typeof frontmatter.author === 'string' && frontmatter.author.trim())
    push(`<meta name="author" content="${escapeHtmlAttribute(frontmatter.author)}">`)

  if (typeof frontmatter.robots === 'string' && frontmatter.robots.trim())
    push(`<meta name="robots" content="${escapeHtmlAttribute(frontmatter.robots)}">`)

  // Arbitrary name/property meta, e.g. `meta: { og:image: /x.png }`.
  if (frontmatter.meta && typeof frontmatter.meta === 'object') {
    for (const [key, value] of Object.entries(frontmatter.meta as Record<string, unknown>)) {
      if (value === undefined || value === null)
        continue
      const attribute = key.startsWith('og:') ? 'property' : 'name'
      push(`<meta ${attribute}="${escapeHtmlAttribute(key)}" content="${escapeHtmlAttribute(String(value))}">`)
    }
  }

  // VitePress-shaped `head: [[tag, attrs], ...]`, for anything the keys above
  // do not cover (preloads, verification tokens, alternate links).
  for (const tag of renderHeadEntries(frontmatter.head))
    push(tag)

  const image = typeof frontmatter.image === 'string' ? frontmatter.image : undefined
  const canonical = typeof frontmatter.canonical === 'string' ? frontmatter.canonical : undefined

  return { documentTitle, pageTitle, description, image, canonical, extraTags: tags.join('\n  ') }
}

/**
 * Render a VitePress-shaped `head` list into tags.
 *
 * One function for the site-wide list and the per-page one, so the rule about
 * what may go in a document head is written once. Only `meta`, `link` and
 * `base`: a `<script>` is not metadata, and a page must not be able to put one
 * in the head through its own frontmatter.
 */
function renderHeadEntries(entries: unknown): string[] {
  if (!Array.isArray(entries))
    return []

  const rendered: string[] = []

  for (const entry of entries) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string')
      continue

    const [tag, attrs] = entry as [string, Record<string, unknown> | undefined]
    if (!['meta', 'link', 'base'].includes(tag.toLowerCase()))
      continue

    const attributes = Object.entries(attrs ?? {})
      .map(([key, value]) => `${escapeHtmlAttribute(key)}="${escapeHtmlAttribute(String(value))}"`)
      .join(' ')

    rendered.push(`<${tag.toLowerCase()}${attributes ? ` ${attributes}` : ''}>`)
  }

  return rendered
}

/**
 * Render the "Edit this page" / "Last updated" strip below a doc page.
 *
 * Both halves are opt-in and independent: a site can show provenance without
 * an edit link, or vice versa, and either can be turned off per page.
 */
async function generateDocFooter(
  config: BunPressConfig,
  frontmatter: Frontmatter,
  locale: string,
  docsDir: string,
  sourceFile?: string,
): Promise<string> {
  const theme = resolveThemeConfig(config)
  let editLinkHtml = ''
  let lastUpdatedHtml = ''

  const editPattern = theme?.editLink?.pattern
  // Without a source file there is nothing to point at — a 404 edit link is
  // worse than none.
  if (editPattern && sourceFile && frontmatter.editLink !== false) {
    const url = buildEditUrl(editPattern, docsDir, sourceFile)
    const text = theme?.editLink?.text ?? 'Edit this page'
    editLinkHtml = `<a class="BPDocFooter-edit" href="${escapeHtmlAttribute(url)}" target="_blank" rel="noopener">`
      + `<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">`
      + `<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"></path>`
      + `</svg>${escapeHtmlAttribute(text)}</a>`
  }

  const lastUpdatedConfig = theme?.lastUpdated
  const enabledForPage = frontmatter.lastUpdated !== false
  const enabledForSite = lastUpdatedConfig !== undefined && lastUpdatedConfig !== false
  // A page can opt in on its own, and can also supply the date itself.
  const explicitDate = typeof frontmatter.lastUpdated === 'string' ? frontmatter.lastUpdated : undefined

  if (enabledForPage && (enabledForSite || frontmatter.lastUpdated === true || explicitDate)) {
    const iso = explicitDate ?? (sourceFile ? await resolveLastUpdated(docsDir, sourceFile) : null)
    if (iso) {
      const settings = typeof lastUpdatedConfig === 'object' ? lastUpdatedConfig : {}
      const formatted = formatLastUpdated(iso, locale, settings.formatOptions)
      if (formatted) {
        const label = settings.text ?? 'Last updated'
        lastUpdatedHtml = `<p class="BPDocFooter-updated">${escapeHtmlAttribute(label)}: `
          + `<time datetime="${escapeHtmlAttribute(iso)}">${escapeHtmlAttribute(formatted)}</time></p>`
      }
    }
  }

  if (!editLinkHtml && !lastUpdatedHtml)
    return ''

  return render('doc-footer', { editLink: editLinkHtml, lastUpdated: lastUpdatedHtml })
}

/**
 * Wrap content in BunPress documentation layout
 */
/** Everything the layout needs about the page beyond its rendered content. */
export interface WrapLayoutOptions {
  /** Preloaded i18n state; resolved from config when omitted. */
  i18n?: ResolvedI18n
  /** Locale to render in. Defaults to the site's default locale. */
  locale?: string
  /** Markdown file this page came from, for the edit link and last-updated. */
  sourceFile?: string
  /** Docs directory the source file is relative to. @default './docs' */
  docsDir?: string
}

export async function wrapInLayout(
  content: string,
  siteConfig: BunPressConfig,
  currentPath: string,
  layout: string = 'doc',
  frontmatter: Frontmatter = {},
  options: WrapLayoutOptions = {},
): Promise<string> {
  const { i18n, locale, sourceFile, docsDir = siteConfig.docsDir || './docs' } = options
  // Resolve i18n up front: the active locale decides which config a page is
  // rendered with, so everything below reads from the merged result.
  const resolvedI18n = i18n ?? await loadI18nTranslations(resolveI18nConfig(siteConfig), siteConfig)
  const activeLocale = locale || resolvedI18n.defaultLocale
  const config = configForLocale(siteConfig, resolvedI18n, activeLocale)
  const t = (key: string): string => resolvedI18n.translate(key, activeLocale)

  // Support both top-level config (VitePress-style) and markdown.title format
  const themeConfig = resolveThemeConfig(config)
  const title = config.title || themeConfig.siteTitle || config.markdown?.title || 'BunPress Documentation'
  const navTitle = themeConfig.siteTitle ?? title

  // The page's own identity, distinct from the site's. Without this every page
  // in a site shipped the same <title>, description, Open Graph and Twitter
  // card — search results and link previews were identical site-wide.
  const pageMeta = resolvePageMeta(frontmatter, content, title, config)
  const documentTitle = pageMeta.documentTitle
  const description = pageMeta.description

  // Get theme CSS (defaults to 'vitepress' theme)
  const themeName = config.theme || 'vitepress'
  const themeCSS = getThemeCSS(themeName)
  const syntaxHighlightingStyles = getSyntaxHighlightingStyles(config.markdown?.syntaxHighlightTheme)

  // Base doc/widget CSS (code-copy buttons, the copy-page dropdown, etc.) ships
  // as the default markdown.css. It must always be present, so inject it
  // unconditionally and treat a user-supplied `markdown.css` as ADDITIVE rather
  // than a replacement — otherwise a custom css string silently breaks widgets.
  const baseDocCss = (defaultConfig.markdown?.css as string) || ''
  const userCss = config.markdown?.css || ''
  const extraCss = userCss && userCss !== baseDocCss ? userCss : ''
  // Last in the cascade so themeConfig wins over both the theme and markdown.css.
  const themeOverrideCss = generateThemeOverrideCss(config)

  // Generate SEO meta tags
  const canonicalUrl = generateCanonicalUrl(config, currentPath, pageMeta.canonical)
  const openGraphTags = generateOpenGraphTags(pageMeta.pageTitle, description, config, currentPath, pageMeta.image)
  const twitterCardTags = generateTwitterCardTags(pageMeta.pageTitle, description, config, pageMeta.image)
  const structuredData = generateStructuredData(pageMeta.pageTitle, description, config, currentPath)

  // Combine all meta tags
  const basicMeta = Object.entries(config.markdown?.meta || {})
    .filter(([key]) => !key.startsWith('og:') && !key.startsWith('twitter:') && key !== 'description' && key !== 'ogImage' && key !== 'twitterCard' && key !== 'twitterSite' && key !== 'twitterImage')
    .map(([key, value]) => `<meta name="${key}" content="${value}">`)
    .join('\n  ')

  // Web fonts: <link> tags (with preconnect) go in <head> via the meta slot;
  // raw @font-face blocks are folded into the stylesheet below.
  const { fontLinks, fontFaceCss } = generateFontTags(config)
  const hreflangTags = generateHreflangTags(resolvedI18n, config, currentPath)

  // The site's own `head` list: favicons, preloads, verification tokens.
  // Early, so a page's frontmatter `head` (inside `pageMeta.extraTags`) comes
  // after it and wins.
  const siteHead = renderHeadEntries(config.head).join('\n  ')

  // Page tags come after the site-wide ones so a page can override them.
  const allMeta = [basicMeta, siteHead, canonicalUrl, hreflangTags, openGraphTags, twitterCardTags, pageMeta.extraTags, fontLinks].filter(Boolean).join('\n  ')

  // Generate analytics scripts
  const fathomScript = generateFathomScript(config)
  const analyticsScript = generateAnalyticsScript(config)

  // Combine custom scripts with analytics and structured data
  const customScripts = config.markdown?.scripts?.map(script => `<script>${script}</script>`).join('\n') || ''
  const localeDetection = generateLocaleDetectionScript(resolvedI18n)
  const scripts = [structuredData, fathomScript, analyticsScript, customScripts, `<script data-bp-screen-gallery="1">${screenGalleryScript}</script>`, localeDetection ? `<script>${localeDetection}</script>` : ''].filter(Boolean).join('\n')

  // Pre-generate nav so we can scan all HTML for crosswind utility classes
  const nav = generateNav(config, currentPath)

  // One nav bar for every layout. It used to be inlined per layout, so the
  // home and page layouts silently shipped without search, the theme toggle
  // or the social links that the doc layout had.
  const searchConfig = config.search ?? config.markdown?.search
  const searchEnabled = searchConfig?.enabled !== false
  // Algolia needs credentials; without them the provider cannot work, so fall
  // back to local rather than rendering a dialog that can never return a hit.
  const algolia = searchConfig?.algolia
  const useAlgolia = searchConfig?.provider === 'algolia'
    && !!algolia?.appId && !!algolia?.apiKey && !!algolia?.indexName

  // prefixRootRelativeAttributes only rewrites href/src/action attributes, so
  // a basePath has to be applied to the fetch URL here — it lives in a script.
  const searchRuntime = buildSearchRuntimeConfig(config, prefixRootPath(config, SEARCH_INDEX_PATH))
  // A translated placeholder beats the English default once locales exist.
  if (!config.search?.placeholder && !config.markdown?.search?.placeholder)
    searchRuntime.placeholder = t('search.placeholder')
  searchRuntime.locale = resolvedI18n.enabled ? activeLocale : null
  const searchOverlay = searchEnabled
    ? await render(useAlgolia ? 'search-algolia' : 'search', {
        placeholder: searchRuntime.placeholder,
        runtimeConfig: JSON.stringify(
          useAlgolia ? { ...searchRuntime, algolia } : searchRuntime,
        ).replace(/</g, '\\u003c'),
      })
    : ''

  // Rendered only when configured — an empty bordered strip at the bottom of
  // every page is worse than no footer.
  const footerConfig = themeConfig.footer
  const footer = (footerConfig?.message || footerConfig?.copyright)
    ? await render('footer', {
        message: footerConfig.message ? `<p class="BPFooter-message">${footerConfig.message}</p>` : '',
        copyright: footerConfig.copyright ? `<p class="BPFooter-copyright">${footerConfig.copyright}</p>` : '',
      })
    : ''

  const localeSwitcher = resolvedI18n.enabled
    ? await render('locale-switcher', {
        label: t('nav.menu'),
        current: localeLabel(resolvedI18n, activeLocale),
        options: resolvedI18n.locales
          .map((code) => {
            const href = localizeUrl(resolvedI18n, code, publicPath(currentPath))
            const current = code === activeLocale ? ' aria-current="true"' : ''
            return `<li><a href="${escapeHtmlAttribute(href)}" data-locale="${escapeHtmlAttribute(code)}"${current}>${escapeHtmlAttribute(localeLabel(resolvedI18n, code))}</a></li>`
          })
          .join('\n    '),
      })
    : ''

  const logo = themeConfig.logo
    ? `<img class="BPNavBarTitle-logo" src="${escapeHtmlAttribute(themeConfig.logo)}" alt="">`
    : ''

  // The stacked nav for narrow viewports. The doc layout already has a
  // hamburger opening the sidebar, which carries the same destinations, so it
  // only ships on the layouts that would otherwise lose their navigation.
  const navScreen = generateNavScreen(config, currentPath)

  // `navbar: false` in frontmatter drops the whole bar — used for embeds and
  // standalone pages that supply their own chrome.
  const navbarFor = async (variant: 'doc' | 'plain'): Promise<string> => frontmatter.navbar === false ? '' : render('navbar', {
    title: navTitle,
    logo,
    localeSwitcher,
    nav,
    navScreen: variant === 'doc' ? '' : navScreen,
    navToggle: variant === 'doc' || !navScreen ? '' : NAV_TOGGLE_BUTTON,
    searchTrigger: searchEnabled ? searchTriggerButton(searchRuntime.placeholder, searchRuntime.shortcuts) : '',
    hamburger: variant === 'doc' ? HAMBURGER_BUTTON : '',
    socialLinks: generateSocialLinks(config),
  })

  // Resolve the initial color theme. A forced 'dark'/'light' is SSR'd onto
  // <html> so the page renders in the right theme with no JS, no flash, and for
  // crawlers; `data-theme-mode` lets the client theme script honor the forced
  // choice instead of the OS preference. 'auto' (default) leaves it to the script.
  const rawDarkMode = config.darkMode ?? config.themeConfig?.darkMode ?? 'auto'
  const themeMode = rawDarkMode === true || rawDarkMode === 'dark'
    ? 'dark'
    : rawDarkMode === false || rawDarkMode === 'light'
      ? 'light'
      : 'auto'
  const htmlClass = themeMode === 'dark' ? 'dark' : ''

  // Home layout - nav bar + hero/features/body, no sidebar
  if (layout === 'home') {
    const crosswindCSS = await generateCrosswindCSSFromHtml(`${content}\n${nav}`)
    const themedCSS = `${fontFaceCss}\n${themeCSS}\n${syntaxHighlightingStyles}\n${messagePreviewCSS}\n${screenGalleryCSS}\n${crosswindCSS}\n${baseDocCss}\n${extraCss}\n${themeOverrideCss}`
    const customCSS = minifyCss(`${themedCSS}\n${darkModeFallbackCSS(themedCSS)}`)

    const html = await render('layout-home', {
      htmlClass,
      themeMode,
      lang: activeLocale,
      title,
      documentTitle,
      description,
      meta: allMeta,
      customCSS,
      navbar: await navbarFor('plain'),
      search: searchOverlay,
      footer,
      content,
    })
    return prefixRootRelativeAttributes(injectSPARouter(injectThemeBootstrap(injectScripts(hoistComponentStyles(html), scripts)), getConfiguredBasePath(config)), config)
  }

  // Page layout - nav bar, full-width content, no sidebar, no TOC
  if (layout === 'page') {
    const crosswindCSS = await generateCrosswindCSSFromHtml(`${content}\n${nav}`)
    const themedCSS = `${fontFaceCss}\n${themeCSS}\n${syntaxHighlightingStyles}\n${messagePreviewCSS}\n${screenGalleryCSS}\n${crosswindCSS}\n${baseDocCss}\n${extraCss}\n${themeOverrideCss}`
    const customCSS = minifyCss(`${themedCSS}\n${darkModeFallbackCSS(themedCSS)}`)

    const html = await render('layout-page', {
      htmlClass,
      themeMode,
      lang: activeLocale,
      title,
      documentTitle,
      description,
      meta: allMeta,
      customCSS,
      navbar: await navbarFor('plain'),
      search: searchOverlay,
      footer,
      content,
    })
    return prefixRootRelativeAttributes(injectSPARouter(injectThemeBootstrap(injectScripts(hoistComponentStyles(html), scripts)), getConfiguredBasePath(config)), config)
  }

  // Documentation layout (default) - with sidebar and TOC
  // The TOC is built before the header is attached so the copy-page control's
  // own markup can never be mistaken for page content.
  const contentWithIds = addHeadingIds(content)
  const outline = await generatePageOutline(contentWithIds, t('toc.title'))
  const sidebar = await generateSidebar(config, currentPath)
  // The bun theme files each page under its section, like bun.com/docs: a
  // breadcrumb above the title and previous/next cards below the page.
  const trail = themeName === 'bun' ? resolveDocTrail(sidebarSectionsFor(config, currentPath), currentPath) : undefined
  const breadcrumb = trail ? renderBreadcrumb(trail, t('breadcrumb.label')) : ''
  const pager = trail
    ? renderDocPager(trail, link => prefixRootPath(config, link), { prev: t('docFooter.prev'), next: t('docFooter.next'), nav: t('docFooter.label') })
    : ''
  // A page whose title lives only in frontmatter still opens with it under
  // the bun theme, its description as the lead, as every bun.com page does.
  const titledContent = trail ? withFrontmatterTitle(contentWithIds, frontmatter) : contentWithIds
  const docContent = attachPageHeader(titledContent, await render('copy-page', {}), outline.inline, breadcrumb)
  const pageTOC = outline.aside

  const crosswindCSS = await generateCrosswindCSSFromHtml(`${docContent}\n${nav}\n${sidebar}`)
  const themedCSS = `${fontFaceCss}\n${themeCSS}\n${syntaxHighlightingStyles}\n${messagePreviewCSS}\n${screenGalleryCSS}\n${crosswindCSS}\n${baseDocCss}\n${longPageCss}\n${extraCss}\n${themeOverrideCss}`
  const customCSS = minifyCss(`${themedCSS}\n${darkModeFallbackCSS(themedCSS)}`)

  const docFooter = `${pager}${await generateDocFooter(config, frontmatter, activeLocale, docsDir, sourceFile)}`

  const html = await render('layout-doc', {
    htmlClass,
    themeMode,
    lang: activeLocale,
    title,
    documentTitle,
    description,
    meta: allMeta,
    customCSS,
    // A very long article is rendered a screen at a time (see long-page.ts).
    docClass: isLongPage(docContent) ? ` ${LONG_PAGE_CLASS}` : '',
    navbar: await navbarFor('doc'),
    search: searchOverlay,
    docFooter,
    footer,
    // `sidebar: false` in frontmatter renders the page full-width, which is
    // what a landing or reference page inside the doc layout usually wants.
    sidebar: frontmatter.sidebar === false ? '' : sidebar,
    content: docContent,
    pageTOC,
  })

  return prefixRootRelativeAttributes(injectSPARouter(injectThemeBootstrap(injectScripts(hoistComponentStyles(html), scripts)), getConfiguredBasePath(config)), config)
}

let _crosswindModule: any = null
let _crosswindLoaded = false

async function loadCrosswind(): Promise<any> {
  if (_crosswindLoaded) return _crosswindModule
  _crosswindLoaded = true
  try {
    _crosswindModule = await import('@cwcss/crosswind')
  }
  catch {
    _crosswindModule = null
  }
  return _crosswindModule
}

async function generateCrosswindCSSFromHtml(html: string): Promise<string> {
  const cw = await loadCrosswind()
  if (!cw) return ''
  const scanner = new cw.Scanner([])
  const classes = scanner.scanContent(html)
  if (classes.size === 0) return ''
  const generator = new cw.CSSGenerator(cw.defaultConfig)
  for (const cls of classes) {
    generator.generate(cls)
  }
  return generator.toCSS(false, false)
}

/**
 * Generate Fathom Analytics tracking script
 */
function generateFathomScript(config: BunPressConfig): string {
  // Check if Fathom is enabled and has a site ID
  if (!config.fathom?.enabled || !config.fathom?.siteId) {
    return ''
  }

  const scriptUrl = config.fathom.scriptUrl || 'https://cdn.usefathom.com/script.js'
  const defer = config.fathom.defer !== false // Default to true
  const honorDNT = config.fathom.honorDNT || false
  const auto = config.fathom.auto !== false // Default to true
  const canonical = config.fathom.canonical
  const spa = config.fathom.spa || false

  // Build data attributes
  const dataAttrs = [
    `data-site="${config.fathom.siteId}"`,
    honorDNT ? 'data-honor-dnt="true"' : '',
    !auto ? 'data-auto="false"' : '',
    canonical ? `data-canonical="${canonical}"` : '',
    spa ? 'data-spa="auto"' : '',
  ].filter(Boolean).join(' ')

  // Build script tag
  return `<script src="${scriptUrl}" ${dataAttrs}${defer ? ' defer' : ''}></script>`
}

/**
 * Generate Analytics tracking script
 * Privacy-focused, cookie-free analytics you can run on your own infrastructure
 *
 * Features:
 * - Uses sendBeacon for reliable tracking (with XHR fallback)
 * - Persists session ID in sessionStorage across page loads
 * - Proper error handling with optional debug mode
 * - Tracks page views, custom events, and outbound links
 */
function generateAnalyticsScript(config: BunPressConfig): string {
  // Support both new `analytics` and deprecated `selfHostedAnalytics`
  const analytics = config.analytics || config.selfHostedAnalytics
  if (!analytics?.enabled || !analytics?.siteId) {
    return ''
  }

  const siteId = escapeAttr(analytics.siteId)

  // An external first-party tracker owns tracking entirely — emit the tag and
  // generate none of the inline client, so the page never runs two trackers.
  // The inline client's honorDNT/hash/outbound options do not apply; that
  // behaviour belongs to the referenced script.
  if (analytics.scriptSrc) {
    return `<script defer src="${escapeAttr(analytics.scriptSrc)}" data-site="${siteId}"></script>`
  }

  // apiEndpoint is now optional - script will fallback to window.ANALYTICS_API_ENDPOINT or '/api/analytics'
  const apiEndpoint = analytics.apiEndpoint ? escapeAttr(analytics.apiEndpoint) : ''
  const honorDnt = analytics.honorDNT ? `var dnt=n.doNotTrack||w.doNotTrack||n.msDoNotTrack;if(dnt==="1"||dnt==="yes"||dnt===true){l('DNT enabled, skipping');return;}` : ''
  const hashTracking = analytics.trackHashChanges ? `w.addEventListener('hashchange',function(){pv();});` : ''
  /* eslint-disable pickier/no-unused-vars -- `e`, `a`, `err` are JS inside a template literal, not real bindings */
  const outboundTracking = analytics.trackOutboundLinks
    ? `d.addEventListener('click',function(e){try{var a=e.target.closest('a');if(a&&a.hostname&&a.hostname!==location.hostname){t('outbound',{url:a.href,text:(a.textContent||'').slice(0,100)});}}
catch (err){l('Outbound error',err);}});`
    : ''
  /* eslint-enable pickier/no-unused-vars */

  const dataApiAttr = apiEndpoint ? ` data-api="${apiEndpoint}"` : ''
  // The path the client posts to, appended to `apiEndpoint`. It was hardcoded
  // as `/collect`, which is the one part of the request a content blocker can
  // match on a first-party domain - so a self-hosted setup could do everything
  // right and still be filtered. Emitted only when it differs from the default,
  // to keep the common case a byte shorter.
  const collectPath = analytics.collectEndpoint
    ? `/${analytics.collectEndpoint.replace(/^\/+/, '')}`
    : '/collect'
  const dataCollectAttr = collectPath === '/collect' ? '' : ` data-collect="${escapeAttr(collectPath)}"`

  /* eslint-disable pickier/no-unused-vars, prefer-const, general/prefer-template */
  return `<!-- ts-analytics: privacy-first analytics -->
<script data-site="${siteId}"${dataApiAttr}${dataCollectAttr} defer>
(function(){
'use strict';
var d=document,w=window,n=navigator,ss=w.sessionStorage,s=d.currentScript;
var site=s.dataset.site,api=s.dataset.api||w.ANALYTICS_API_ENDPOINT||'/api/analytics';
var collect=s.dataset.collect||'/collect';
var debug=w.ANALYTICS_DEBUG||false;
function l(){if(debug&&w.console)console.log.apply(console,['[Analytics]'].concat([].slice.call(arguments)));}
try{
${honorDnt}
var SK='_tsa_sid',VK='_tsa_vid';
var sid=ss.getItem(SK);
if(!sid){sid=Math.random().toString(36).slice(2)+Date.now().toString(36);ss.setItem(SK,sid);l('New session',sid);}
var vid=null;try{vid=localStorage.getItem(VK);if(!vid){vid=Math.random().toString(36).slice(2)+Math.random().toString(36).slice(2);localStorage.setItem(VK,vid);}}
catch (e){}
function send(url,data){
var payload=JSON.stringify(data);
l('Sending to',url,data.e);
var sent=false;
if(n.sendBeacon){
try{sent=n.sendBeacon(url,payload);if(sent){l('Sent via beacon',data.e);return true;}}
catch (e){l('Beacon failed',e);}
}
if(!sent){
try{
var x=new XMLHttpRequest();
x.open('POST',url,true);
x.setRequestHeader('Content-Type','application/json');
x.onload=function(){l('XHR complete',x.status);};
x.onerror=function(){l('XHR error');};
x.send(payload);
l('Sent via XHR',data.e);
return true;
}
catch(e){l('XHR failed',e);}
}
return sent;
}
function t(e,p){
try{
var data={s:site,sid:sid,e:e,p:p||{},u:location.href,r:d.referrer||'',t:d.title||'',sw:screen.width,sh:screen.height,ts:Date.now()};
if(vid)data.vid=vid;
send(api+collect,data);
}
catch(err){l('Track error',err);}
}
var pvSent={};function pv(){var p=location.pathname;if(pvSent[p]&&Date.now()-pvSent[p]<1000)return;pvSent[p]=Date.now();l('Pageview',p);t('pageview',{path:p});}
${hashTracking}
${outboundTracking}
var hp=history.pushState;if(hp){history.pushState=function(){hp.apply(history,arguments);pv();};}
var hr=history.replaceState;if(hr){history.replaceState=function(){hr.apply(history,arguments);};}
w.addEventListener('popstate',pv);
l('readyState:',d.readyState);
if(d.readyState==='complete'||d.readyState==='interactive'){setTimeout(pv,0);}
else {w.addEventListener('load',pv);d.addEventListener('DOMContentLoaded',pv);}
w.addEventListener('visibilitychange',function(){if(d.visibilityState==='hidden'){t('session_end',{duration:Date.now()-(ss.getItem('_tsa_start')||Date.now())});}});
ss.setItem('_tsa_start',Date.now());
w.bunpressAnalytics={track:function(name,props){t('event',{name:name,properties:props});},debug:function(v){debug=v!==false;w.ANALYTICS_DEBUG=debug;}};
l('Initialized',site);
}
catch(err){if(w.console)console.error('[Analytics] Init error:',err);}
})();
</script>`
  /* eslint-enable pickier/no-unused-vars, prefer-const, general/prefer-template */
}

/**
 * Escape attribute value for safe HTML insertion
 */
function escapeAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Parse YAML frontmatter from markdown using Bun's native YAML parser
 */
function parseFrontmatter(markdown: string): { frontmatter: any, content: string } {
  // Normalize CRLF to LF for cross-platform compatibility
  const normalized = markdown.replace(/\r\n/g, '\n')
  const frontmatterRegex = /^---\n([\s\S]*?)\n---\n?/
  const match = normalized.match(frontmatterRegex)

  if (!match) {
    return { frontmatter: {}, content: normalized }
  }

  const frontmatterText = match[1]
  const content = normalized.slice(match[0].length)

  try {
    // Use Bun's native YAML parser
    const frontmatter = YAML.parse(frontmatterText)
    return { frontmatter, content }
  }
  catch {
    // Retry: wrap unquoted values containing double quotes in single quotes
    // Handles common pattern like:  details: "Some quote," attribution.
    // which YAML misinterprets as a double-quoted string
    try {
      const fixed = frontmatterText.replace(
        /^(\s*\w+:\s*)"(.+)",\s*(.+)$/gm,
        `$1'"$2," $3'`,
      )
      const frontmatter = YAML.parse(fixed)
      return { frontmatter, content }
    }
    catch (retryError) {
      console.error('Failed to parse frontmatter YAML:', retryError)
      return { frontmatter: {}, content: markdown }
    }
  }
}

/**
 * Generate hero section HTML from frontmatter
 */
// eslint-disable-next-line pickier/no-unused-vars
async function generateHero(hero: any): Promise<string> {
  if (!hero)
    return ''

  const name = hero.name
    ? `<p class="BPHero-name">${hero.name}</p>`
    : ''
  const text = hero.text
    ? `<h1 class="BPHero-text">${hero.text}</h1>`
    : ''
  const tagline = hero.tagline
    ? `<p class="BPHero-tagline">${hero.tagline}</p>`
    : ''

  let actions = ''
  if (hero.actions) {
    const actionButtons = hero.actions.map((action: any) => {
      const cls = action.theme === 'brand' ? 'BPButton BPButton-brand' : 'BPButton BPButton-alt'
      return `<a class="${cls}" href="${action.link}">${action.text}</a>`
    }).join('\n      ')
    actions = `<div class="BPHero-actions">${actionButtons}</div>`
  }

  // A small link above the headline: the release note, the launch post, the
  // "what changed" pointer. It is the one label a hero gets, so it renders
  // instead of an eyebrow rather than alongside one.
  const announcement = hero.announcement
    ? `<a class="BPHero-announcement" href="${escapeHtmlAttribute(hero.announcement.link || '#')}">
      ${hero.announcement.tag ? `<span class="BPHero-announcement-tag">${hero.announcement.tag}</span>` : ''}
      <span class="BPHero-announcement-text">${hero.announcement.text || ''}</span>
      <svg class="BPHero-announcement-arrow" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"></path></svg>
    </a>`
    : ''

  // The hero visual. A tool that people read code to evaluate is better
  // served by a real, highlighted sample than by a logo: `hero.code` renders
  // through the same highlighter as a markdown fence, so it is real code with
  // real tokens rather than a picture of code.
  const heroImage = hero.image
    ? `<div class="hero-image"><img src="${escapeHtmlAttribute(hero.image)}" alt="${escapeHtmlAttribute(hero.name || '')}" /></div>`
    : ''
  // `code` wins over `image` when it has something to show. If every sample
  // turned out to be blank, a configured image is still better than a hero
  // with a hole where its visual was.
  const image = (hero.code ? await generateHeroCode(hero.code) : '') || heroImage

  return await render('hero', {
    announcement,
    name,
    text,
    tagline,
    actions,
    image,
  })
}

/**
 * Render `hero.code` as a titled code panel.
 *
 * Accepts a single sample, or a list of them for a tabbed panel:
 *
 *   hero:
 *     code:
 *       lang: ts
 *       file: server.ts
 *       content: |
 *         export default { fetch: () => new Response('hi') }
 */
async function generateHeroCode(code: any): Promise<string> {
  const samples: any[] = Array.isArray(code) ? code : [code]
  const usable = samples.filter(sample => typeof sample?.content === 'string' && sample.content.trim())
  if (usable.length === 0)
    return ''

  const panels = await Promise.all(usable.map(async (sample, index) => {
    const lang = sample.lang || 'ts'
    const highlighted = await highlightCode(sample.content.replace(/\n+$/, ''), lang)
    return `<div class="BPHeroCode-panel" data-index="${index}"${index === 0 ? '' : ' hidden'}>
        <pre data-lang="${escapeHtmlAttribute(lang)}"><code class="language-${escapeHtmlAttribute(lang)}">${highlighted}</code></pre>
      </div>`
  }))

  // One sample gets a filename caption; several get tabs. Both live in the
  // same strip so the panel keeps one silhouette either way.
  const head = usable.length > 1
    ? `<div class="BPHeroCode-tabs" role="tablist">${usable.map((sample, index) =>
      `<button class="BPHeroCode-tab${index === 0 ? ' is-active' : ''}" type="button" role="tab" aria-selected="${index === 0}" onclick="switchHeroCodeTab(this, ${index})">${sample.file || sample.lang || `Example ${index + 1}`}</button>`,
    ).join('')}</div>`
    : usable[0].file
      ? `<span class="BPHeroCode-file">${usable[0].file}</span>`
      : ''

  return `<div class="BPHeroCode">
    <div class="BPHeroCode-head">${head}</div>
    <div class="BPHeroCode-body">${panels.join('')}</div>
  </div>`
}

/**
 * Generate features grid HTML from frontmatter
 */
// Map icon names to simple SVG icons (subset for common doc icons)
const featureIconMap: Record<string, string> = {
  Fast: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>',
  Shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  Blade: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
  Tools: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
  Components: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
  Stream: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 12h6l3-9 3 18 3-9h5"/></svg>',
  Desktop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8m-4-4v4"/></svg>',
  Parser: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M16 18l6-6-6-6M8 6l-6 6 6 6"/></svg>',
  Icons: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
}

function getFeatureIcon(icon: string): string {
  // If it's an emoji or HTML, pass through
  if (icon.startsWith('<') || /\p{Emoji}/u.test(icon)) return icon
  // Check icon map
  return featureIconMap[icon] || `<span class="BPFeature-icon-text">${icon.charAt(0)}</span>`
}

async function generateFeatures(features: any[]): Promise<string> {
  if (!features || features.length === 0)
    return ''

  const items = features.map(feature => {
    const icon = feature.icon ? getFeatureIcon(feature.icon) : ''
    const iconHtml = icon ? `<div class="BPFeature-icon">${icon}</div>` : ''
    const link = feature.link
    const tag = link ? 'a' : 'div'
    const linkAttr = link ? ` href="${escapeHtmlAttribute(link)}"` : ''
    // A `span` lets a grid of equal tiles become a bento: the cell claims that
    // many columns at desktop width and collapses back to one on narrow
    // screens with the rest of the grid.
    const span = Number(feature.span) > 1 ? ` style="--bp-feature-span:${Math.min(Math.trunc(Number(feature.span)), 3)}"` : ''
    const linkClass = link ? ' is-linked' : ''
    // The title is an h2, not an h3: a home page is the hero's h1 and then
    // these, with nothing in between, and a level skipped is a heading an
    // outline (or a screen reader's heading list) cannot place. Its size comes
    // from the class, so the level is free to be the right one.
    //
    // A card that navigates says so. Without it a linked card and a static one
    // are indistinguishable until the pointer is already on them.
    const cta = link
      ? `<span class="BPFeature-link">${feature.linkText || 'Learn more'}<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7"></path></svg></span>`
      : ''
    return `
    <${tag} class="BPFeature${linkClass}"${linkAttr}${span}>
      ${iconHtml}
      <h2 class="BPFeature-title">${feature.title || ''}</h2>
      <p class="BPFeature-details">${feature.details || ''}</p>
      ${cta}
    </${tag}>`
  }).join('')

  return await render('features', {
    items,
  })
}

/**
 * Process emoji shortcodes like :tada:, :rocket:, etc.
 * Converts emoji shortcodes to their Unicode equivalents
 */
function processEmoji(content: string): string {
  const emojiMap: Record<string, string> = {
    // Smileys & Emotion
    'smile': '😄',
    'laughing': '😆',
    'blush': '😊',
    'heart_eyes': '😍',
    'kissing_heart': '😘',
    'relaxed': '☺️',
    'wink': '😉',
    'grin': '😁',
    'joy': '😂',
    'sweat_smile': '😅',
    'rofl': '🤣',
    'thinking': '🤔',
    'zipper_mouth': '🤐',
    'neutral_face': '😐',
    'expressionless': '😑',
    'confused': '😕',
    'worried': '😟',
    'slightly_frowning_face': '🙁',
    'frowning_face': '☹️',
    'persevere': '😣',
    'disappointed': '😞',
    'sweat': '😓',
    'tired_face': '😫',
    'cry': '😢',
    'sob': '😭',
    'triumph': '😤',
    'angry': '😠',
    'rage': '😡',
    'no_mouth': '😶',
    'sleeping': '😴',
    '+1': '👍',
    'thumbsup': '👍',
    '-1': '👎',
    'thumbsdown': '👎',
    'clap': '👏',
    'raised_hands': '🙌',
    'pray': '🙏',
    'wave': '👋',
    'ok_hand': '👌',
    'point_up': '☝️',
    'point_down': '👇',
    'point_left': '👈',
    'point_right': '👉',
    'muscle': '💪',

    // Symbols & Signs
    'heart': '❤️',
    'blue_heart': '💙',
    'green_heart': '💚',
    'yellow_heart': '💛',
    'purple_heart': '💜',
    'broken_heart': '💔',
    'sparkling_heart': '💖',
    'star': '⭐',
    'star2': '🌟',
    'sparkles': '✨',
    'boom': '💥',
    'fire': '🔥',
    'tada': '🎉',
    'confetti_ball': '🎊',
    'rocket': '🚀',
    'zap': '⚡',
    'bulb': '💡',
    'bell': '🔔',
    'mega': '📣',
    'loudspeaker': '📢',
    'warning': '⚠️',
    'white_check_mark': '✅',
    'check': '✅',
    'x': '❌',
    'heavy_check_mark': '✔️',
    'heavy_multiplication_x': '✖️',
    'question': '❓',
    'grey_question': '❔',
    'exclamation': '❗',
    'grey_exclamation': '❕',
    'heavy_plus_sign': '➕',
    'heavy_minus_sign': '➖',

    // Objects & Tools
    'pencil2': '✏️',
    'memo': '📝',
    'book': '📖',
    'books': '📚',
    'bookmark': '🔖',
    'mag': '🔍',
    'mag_right': '🔎',
    'lock': '🔒',
    'unlock': '🔓',
    'key': '🔑',
    'link': '🔗',
    'computer': '💻',
    'email': '📧',
    'inbox_tray': '📥',
    'outbox_tray': '📤',
    'package': '📦',
    'file_folder': '📁',
    'open_file_folder': '📂',
    'page_facing_up': '📄',
    'calendar': '📅',
    'chart_with_upwards_trend': '📈',
    'chart_with_downwards_trend': '📉',
    'bar_chart': '📊',
    'clipboard': '📋',
    'pushpin': '📌',
    'round_pushpin': '📍',
    'paperclip': '📎',
    'straight_ruler': '📏',
    'wrench': '🔧',
    'hammer': '🔨',
    'gear': '⚙️',
    'nut_and_bolt': '🔩',

    // Nature & Animals
    'seedling': '🌱',
    'evergreen_tree': '🌲',
    'deciduous_tree': '🌳',
    'palm_tree': '🌴',
    'cactus': '🌵',
    'herb': '🌿',
    'shamrock': '☘️',
    'four_leaf_clover': '🍀',
    'bug': '🐛',
    'bee': '🐝',
    'bird': '🐦',
    'dog': '🐶',
    'cat': '🐱',
    'penguin': '🐧',
    'turtle': '🐢',
    'fish': '🐟',

    // Food & Drink
    'coffee': '☕',
    'tea': '🍵',
    'beer': '🍺',
    'beers': '🍻',
    'wine_glass': '🍷',
    'pizza': '🍕',
    'hamburger': '🍔',
    'fries': '🍟',
    'cake': '🍰',
    'birthday': '🎂',
    'cookie': '🍪',
    'doughnut': '🍩',
    'apple': '🍎',
    'green_apple': '🍏',
    'banana': '🍌',
    'strawberry': '🍓',

    // Places & Transportation
    'house': '🏠',
    'office': '🏢',
    'hospital': '🏥',
    'school': '🏫',
    'car': '🚗',
    'taxi': '🚕',
    'bus': '🚌',
    'train': '🚂',
    'airplane': '✈️',
    'ship': '🚢',
    'bike': '🚲',

    // Activities & Events
    'soccer': '⚽',
    'basketball': '🏀',
    'football': '🏈',
    'baseball': '⚾',
    'tennis': '🎾',
    'trophy': '🏆',
    'medal': '🏅',
    'dart': '🎯',
    'game_die': '🎲',
    'musical_note': '🎵',
    'notes': '🎶',
    'art': '🎨',
    'camera': '📷',
    'movie_camera': '🎥',

    // Flags (common ones)
    'checkered_flag': '🏁',
    'triangular_flag_on_post': '🚩',
    'flag_us': '🇺🇸',
    'flag_gb': '🇬🇧',
    'flag_fr': '🇫🇷',
    'flag_de': '🇩🇪',
    'flag_jp': '🇯🇵',
    'flag_cn': '🇨🇳',
  }

  // Replace emoji shortcodes with Unicode emoji
  return content.replace(/:(\w+):/g, (match, shortcode) => {
    return emojiMap[shortcode] || match
  })
}

/**
 * Process inline badges like <Badge type="info" text="v2.0" />
 * Supports types: info, tip, warning, danger
 */
function processBadges(content: string): string {
  // Match <Badge> components with type and text attributes in any order
  // Fixed: use [^/>]+ to avoid backtracking with \s+
  const badgeRegex = /<Badge([^/>]+)\/>/gi

  return content.replace(badgeRegex, (_match, attributes) => {
    const typeMatch = attributes.match(/type="(info|tip|warning|danger)"/i)
    const textMatch = attributes.match(/text="([^"]+)"/)
    const type = typeMatch ? typeMatch[1].toLowerCase() : 'info'
    const text = textMatch ? textMatch[1] : ''
    return `<span class="badge badge-${type}">${text}</span>`
  })
}

/**
 * Process external links in HTML to add target="_blank" and rel="noreferrer".
 * `autoTarget` and `autoRel` are the documented sub-toggles; a site that wants
 * external links to open in place can turn either off independently.
 */
function processExternalLinksHtml(html: string, autoTarget: boolean = true, autoRel: boolean = true): string {
  // Match HTML anchor tags
  return html.replace(/<a\s+href="([^"]+)"([^>]*)>/g, (match, url, rest) => {
    // Skip if already has target attribute
    if (rest.includes('target='))
      return match

    // Check if it's an external link (starts with http:// or https://)
    const isExternal = url.startsWith('http://') || url.startsWith('https://')

    if (isExternal) {
      const target = autoTarget ? ' target="_blank"' : ''
      const rel = autoRel ? ' rel="noreferrer noopener"' : ''
      return `<a href="${url}"${target}${rel}${rest}>`
    }

    // Internal link - keep as is
    return match
  })
}

/**
 * Add external link icons to links with target="_blank"
 */
function addExternalLinkIcons(html: string): string {
  // Find </a> tags that belong to external links (those with target="_blank")
  // Use [\s\S]+? to also match links containing HTML (e.g. <code>, <strong>)
  return html.replace(/<a\s+href="([^"]+)"\s+target="_blank"[^>]*>[\s\S]+?<\/a>/g, (match, _url) => {
    // Don't add icon if it already has one
    if (match.includes('external-link-icon'))
      return match

    const externalIcon = '<svg class="external-link-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>'
    return match.replace('</a>', `${externalIcon}</a>`)
  })
}

/**
 * Post-process images in HTML to add lazy loading
 */
function processImagesHtml(html: string): string {
  // Add lazy loading to img tags without loading attribute
  return html.replace(/<img(\s[^>]*?)>/g, (match, attrs: string) => {
    if (/\bloading\s*=/.test(attrs))
      return match

    const cleaned = attrs.trim().replace(/\/$/, '').trimEnd()
    return `<img ${cleaned} loading="lazy" decoding="async">`
  })
}

/**
 * Extract TOC data from markdown content
 * Returns the TOC HTML and content with placeholder
 */
function extractTocData(content: string, tocConfig?: any): { content: string, tocHtml: string | null } {
  // Check if content contains [[toc]] macro
  if (!content.includes('[[toc]]')) {
    return { content, tocHtml: null }
  }

  // Extract headings from the content
  const headings = extractHeadings(content)

  // Apply config filters
  const config = { ...defaultTocConfig, ...tocConfig }
  const filteredHeadings = filterHeadings(headings, config)

  // Build hierarchy
  const hierarchicalHeadings = buildTocHierarchy(filteredHeadings)

  // Generate inline TOC HTML
  const tocData = {
    items: hierarchicalHeadings,
    title: config.title || 'Table of Contents',
    config,
  }

  const tocHtml = generateInlineTocHtml(tocData)

  // Replace [[toc]] with a placeholder that won't be affected by markdown processing
  const placeholder = '<!--INLINE_TOC_PLACEHOLDER-->'
  const contentWithPlaceholder = content.replace(/\[\[toc\]\]/g, placeholder)

  return { content: contentWithPlaceholder, tocHtml }
}

/**
 * Replace TOC placeholder with actual TOC HTML
 */
function injectTocHtml(html: string, tocHtml: string): string {
  return html.replace(/<!--INLINE_TOC_PLACEHOLDER-->/g, tocHtml)
}

/**
 * Fence a block's body so the markdown parser still sees it as markdown.
 *
 * Containers and alerts are emitted as HTML wrappers into the markdown stream.
 * CommonMark ends an HTML block at the first blank line, so padding the body
 * with blank lines leaves it OUTSIDE the wrapper's HTML block — which means
 * lists, nested code fences, tables and headings inside a `::: tip` or a
 * `> [!NOTE]` are parsed normally instead of being flattened into one
 * paragraph per line. Code fences survive too: this runs before
 * extractAndProcessCodeBlocks, so they still get syntax highlighting.
 *
 * Left-trimming each line matters: markdown inside a container is often
 * indented to match the fence, and four leading spaces would otherwise turn a
 * paragraph into an indented code block.
 */
function asEmbeddedMarkdown(body: string): string {
  const lines = body.replace(/\s+$/, '').split('\n')
  const indents = lines
    .filter(line => line.trim())
    .map(line => line.match(/^[ \t]*/)![0].length)
  const commonIndent = indents.length > 0 ? Math.min(...indents) : 0
  const dedented = lines.map(line => line.slice(commonIndent)).join('\n').trim()

  return dedented ? `\n\n${dedented}\n\n` : ''
}

/**
 * Process GitHub-flavored alerts like > [!NOTE], > [!TIP], etc.
 */
async function processGitHubAlerts(content: string): Promise<string> {
  const alertRegex = /^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*\n((?:>\s*.*\n?)*)/gm

  const matches = Array.from(content.matchAll(alertRegex))

  let result = content
  for (const match of matches.reverse()) {
    const [fullMatch, type, alertContent] = match

    // Remove the > prefix from each line of content
    const unquoted = alertContent
      .split('\n')
      .map(line => line.replace(/^>\s?/, ''))
      .join('\n')

    const alertType = type.toLowerCase()
    const alertHtml = await render(`blocks/alerts/${alertType}`, {
      content: asEmbeddedMarkdown(unquoted),
    })

    result = `${result.slice(0, match.index)}\n\n${alertHtml}\n\n${result.slice(match.index! + fullMatch.length)}`
  }

  return result
}

/**
 * Process code imports from files
 * Syntax: <<< @/filepath or <<< @/filepath{1-10} or <<< @/filepath#region
 * Optional label: <<< @/filepath [label]
 */
async function processCodeImports(content: string, rootDir: string): Promise<string> {
  // Fixed: remove unnecessary escape character for [, keep escape for { as it's meaningful
  const importRegex = /^<<<\s+@\/([^\s[{#]+)(?:\{(\d+)-(\d+)\}|#(\w+))?\s*(?:\[[^\]]+\]\s*)?$/gm
  const matches = Array.from(content.matchAll(importRegex))

  let result = content
  for (const match of matches.reverse()) {
    const [fullMatch, filepath, startLine, endLine, regionName] = match

    try {
      // Resolve file path relative to root directory
      const { join } = await import('node:path')
      const fullPath = join(rootDir, filepath)

      // Read the file
      const file = Bun.file(fullPath)
      if (!(await file.exists())) {
        console.warn(`Code import: File not found: ${fullPath}`)
        continue
      }

      const fileContent = await file.text()
      let lines = fileContent.split('\n')

      // Extract language from file extension
      const ext = filepath.split('.').pop() || ''
      const langMap: Record<string, string> = {
        js: 'javascript',
        ts: 'typescript',
        jsx: 'jsx',
        tsx: 'tsx',
        py: 'python',
        rb: 'ruby',
        go: 'go',
        rs: 'rust',
        java: 'java',
        cpp: 'cpp',
        c: 'c',
        cs: 'csharp',
        php: 'php',
        sh: 'bash',
        bash: 'bash',
        yaml: 'yaml',
        yml: 'yaml',
        json: 'json',
        md: 'markdown',
        html: 'html',
        css: 'css',
        scss: 'scss',
        vue: 'vue',
      }
      const lang = langMap[ext] || ext

      // Process line range
      if (startLine && endLine) {
        const start = Number.parseInt(startLine) - 1 // Convert to 0-indexed
        const end = Number.parseInt(endLine)
        lines = lines.slice(start, end)
      }
      // Process region
      else if (regionName) {
        const regionStart = lines.findIndex(line =>
          line.includes(`#region ${regionName}`)
          || line.includes(`// region ${regionName}`)
          || line.includes(`# region ${regionName}`),
        )
        const regionEnd = lines.findIndex((line, idx) =>
          idx > regionStart && (line.includes('#endregion') || line.includes('// endregion') || line.includes('# endregion')),
        )

        if (regionStart !== -1 && regionEnd !== -1) {
          lines = lines.slice(regionStart + 1, regionEnd)
        }
        else {
          console.warn(`Code import: Region '${regionName}' not found in ${filepath}`)
        }
      }

      // Generate code block
      const code = lines.join('\n')
      const codeBlock = `\`\`\`${lang}\n${code}\n\`\`\``

      result = result.slice(0, match.index) + codeBlock + result.slice(match.index! + fullMatch.length)
    }
    catch (error) {
      console.error(`Error importing code from ${filepath}:`, error)
    }
  }

  return result
}

/**
 * Process markdown file inclusion
 * Syntax: <!--@include: ./filepath.md--> or <!--@include: ./filepath.md{10-20}--> or <!--@include: ./filepath.md{#region}-->
 */
async function processMarkdownIncludes(content: string, rootDir: string, processedFiles = new Set<string>(), pageContext?: MarkdownPageContext, origins?: MarkdownLinkOrigins): Promise<string> {
  const includeRegex = /<!--@include:\s*([^\s{]+)(?:\{(\d+)-(\d+)\}|\{#([\w-]+)\})?\s*-->/g
  const matches = Array.from(content.matchAll(includeRegex))

  let result = content
  for (const match of matches.reverse()) {
    const [fullMatch, filepath, startLine, endLine, regionName] = match

    try {
      if (pageContext) {
        const before = content.slice(0, match.index)
        const after = content.slice(match.index! + fullMatch.length)
        if (!/(?:^|\n) {0,3}$/.test(before) || !/^[ \t]*(?:\r?\n|$)/.test(after))
          throw new Error('Source-aware Markdown includes must be on their own line')
      }
      // Resolve file path relative to root directory
      const { join, resolve } = await import('node:path')
      const fullPath = resolve(join(rootDir, filepath))

      // Prevent circular includes
      if (processedFiles.has(fullPath)) {
        console.warn(`Markdown include: Circular reference detected for ${filepath}`)
        continue
      }

      // Read the file
      const file = Bun.file(fullPath)
      if (!(await file.exists())) {
        console.warn(`Markdown include: File not found: ${fullPath}`)
        continue
      }

      const fileContent = await file.text()
      let lines = fileContent.split('\n')

      // Process line range
      if (startLine && endLine) {
        const start = Number.parseInt(startLine) - 1 // Convert to 0-indexed
        const end = Number.parseInt(endLine)
        lines = lines.slice(start, end)
      }
      // Process region
      else if (regionName) {
        const regionStart = lines.findIndex(line =>
          line.includes(`<!-- #region ${regionName} -->`)
          || line.includes(`<!-- region ${regionName} -->`),
        )
        const regionEnd = lines.findIndex((line, idx) =>
          idx > regionStart && (line.includes('<!-- #endregion -->') || line.includes('<!-- endregion -->')),
        )

        if (regionStart !== -1 && regionEnd !== -1) {
          lines = lines.slice(regionStart + 1, regionEnd)
        }
        else {
          console.warn(`Markdown include: Region '${regionName}' not found in ${filepath}`)
          continue // Skip this include if region not found
        }
      }

      let includedContent = lines.join('\n')

      // Mark this file as processed to prevent circular includes
      const newProcessedFiles = new Set(processedFiles)
      newProcessedFiles.add(fullPath)

      // Recursively process includes in the included file
      includedContent = await withCodeMasked(includedContent, masked => processMarkdownIncludes(masked, rootDir, newProcessedFiles, pageContext, origins))

      if (pageContext && origins) {
        // Parser-preserved comments delimit origins without parsing authored
        // Markdown links ourselves. Unique markers cannot alias author text.
        const token = `bunpress-source-${randomUUID()}`
        origins.set(`${token}:start`, { ...pageContext.page, sourceFile: fullPath })
        origins.set(`${token}:end`, null)
        includedContent = `\n<!--${token}:start-->\n\n${includedContent}\n\n<!--${token}:end-->\n`
      }

      result = result.slice(0, match.index) + includedContent + result.slice(match.index! + fullMatch.length)
    }
    catch (error) {
      if (pageContext)
        throw error
      console.error(`Error including markdown from ${filepath}:`, error)
    }
  }

  return result
}

/**
 * Process code groups (tabbed code blocks)
 */
// eslint-disable-next-line pickier/no-unused-vars
async function processCodeGroups(content: string): Promise<string> {
  // Fixed: use (?:(?!^:::)[\s\S])* instead of [\s\S]*? to avoid backtracking with \s*
  const codeGroupRegex = /^:::\s+code-group[ \t]*\n((?:(?!^:::)[\s\S])*)^:::$/gm
  const matches = Array.from(content.matchAll(codeGroupRegex))

  let result = content
  for (const match of matches.reverse()) {
    const [fullMatch, innerContent] = match

    // Extract individual code blocks with labels
    // Fixed: use (?:(?!^```)[\s\S])* to avoid backtracking with \s*
    const codeBlockRegex = /^```(\w+)[ \t]+\[([^\]]+)\][ \t]*\n((?:(?!^```)[\s\S])*)^```$/gm
    const codeBlocks = Array.from(innerContent.matchAll(codeBlockRegex))

    if (codeBlocks.length === 0)
      continue

    // IDs are content-addressed so identical source produces byte-identical
    // output. Include the source offset to keep repeated identical groups on a
    // page distinct without relying on process-global or random state.
    const groupHasher = new Bun.CryptoHasher('sha256')
    groupHasher.update(`${match.index}\0${fullMatch}`)
    const groupId = `code-group-${groupHasher.digest('hex').slice(0, 12)}`

    // Generate tab buttons HTML
    const tabsHtml = codeBlocks
      .map((block, index) => {
        const label = block[2]
        const isActive = index === 0
        return `<button class="code-group-tab${isActive ? ' active' : ''}" onclick="switchCodeTab('${groupId}', ${index})">${label}</button>`
      })
      .join('')

    // Generate code panels HTML
    const panelsHtml = await Promise.all(
      codeBlocks.map(async (block, index) => {
        const lang = block[1]
        const code = block[3]
        const isActive = index === 0

        // Apply syntax highlighting to the code
        const theme = config.markdown?.syntaxHighlightTheme || 'github-light'
        const highlightedCode = await highlightCode(code, lang, theme)

        const preHtml = `<pre data-lang="${lang}"><code class="language-${lang}">${highlightedCode}</code></pre>`
        return `<div class="code-group-panel${isActive ? ' active' : ''}" data-panel="${index}">\n  ${preHtml}\n</div>`
      }),
    )

    const codeGroupHtml = [
      `<div class="code-group" id="${groupId}">`,
      `  <div class="code-group-tabs">`,
      `    ${tabsHtml}`,
      `  </div>`,
      `  <div class="code-group-panels">`,
      `    ${panelsHtml.join('\n')}`,
      `  </div>`,
      `</div>`,
    ].join('\n')

    result = result.slice(0, match.index) + codeGroupHtml + result.slice(match.index! + fullMatch.length)
  }

  return result
}

/**
 * Process custom containers like ::: info, ::: tip, etc.
 */
async function processContainers(content: string): Promise<string> {
  // Fixed: use (?:(?!^:::)[\s\S])* to avoid backtracking, use [^\n\t ]+ then [^\n]* to avoid backtracking
  const containerRegex = /^:::\s+(info|tip|warning|danger|details|raw)(?: +([^\n\t ][^\n]*))?\n((?:(?!^:::)[\s\S])*)^:::$/gm

  const matches = Array.from(content.matchAll(containerRegex))

  let result = content
  for (const match of matches.reverse()) { // Process in reverse to maintain correct indices
    const [fullMatch, type, customTitle, innerContent] = match
    const defaultTitles: Record<string, string> = {
      info: 'INFO',
      tip: 'TIP',
      warning: 'WARNING',
      danger: 'DANGER',
      details: 'Details',
      raw: '',
    }

    const title = (customTitle && customTitle.trim()) || defaultTitles[type]

    const rendered = await render(`blocks/containers/${type}`, {
      title,
      content: asEmbeddedMarkdown(innerContent),
    })
    // A title the author did not write is only the block's type spelled out.
    // Marked, so a theme that shows the type another way (an icon) can drop it.
    const containerHtml = customTitle?.trim()
      ? rendered
      : rendered.replace('class="custom-block-title"', 'class="custom-block-title is-default"')

    result = `${result.slice(0, match.index)}\n\n${containerHtml}\n\n${result.slice(match.index! + fullMatch.length)}`
  }

  return result
}

/**
 * Parse code fence info string to extract language, line highlights, and flags
 * Examples:
 * - js{4} -> { lang: 'js', highlights: [4], showLineNumbers: false }
 * - ts{1,4,6-8}:line-numbers -> { lang: 'ts', highlights: [1,4,6,7,8], showLineNumbers: true }
 */
function parseCodeFenceInfo(infoString: string): {
  lang: string
  highlights: number[]
  showLineNumbers: boolean
} {
  // Extract language (everything before { or :)
  const langMatch = infoString.match(/^([\w#+.-]+)/)
  const lang = langMatch ? langMatch[1] : ''

  // Extract line highlights
  const highlightMatch = infoString.match(/\{([^}]+)\}/)
  const highlights: number[] = []

  if (highlightMatch) {
    const ranges = highlightMatch[1].split(',')
    for (const range of ranges) {
      const trimmed = range.trim()
      if (trimmed.includes('-')) {
        const [start, end] = trimmed.split('-').map(Number)
        for (let i = start; i <= end; i++) {
          highlights.push(i)
        }
      }
      else {
        highlights.push(Number(trimmed))
      }
    }
  }

  // Check for :line-numbers flag
  const showLineNumbers = infoString.includes(':line-numbers')

  return { lang, highlights, showLineNumbers }
}

/**
 * Process code blocks with advanced features (line highlighting, line numbers, focus, etc.)
 */
// eslint-disable-next-line pickier/no-unused-vars
async function processCodeBlock(lines: string[], startIndex: number, codeFeatures: CodeBlockFeatures): Promise<{ html: string, endIndex: number }> {
  const firstLine = lines[startIndex]

  // Count the number of backticks in the opening fence (supports 3, 4, 5+ backticks)
  const backtickMatch = firstLine.match(/^(`{3,})/)
  const fenceLength = backtickMatch ? backtickMatch[1].length : 3
  const _closingFence = '`'.repeat(fenceLength)

  const infoString = firstLine.substring(fenceLength).trim() // Remove opening backticks

  // Parse info string
  const parsed = parseCodeFenceInfo(infoString)
  const lang = parsed.lang
  // A disabled extra means the marker is simply not acted on; the code itself
  // still renders, which is what a reader needs either way.
  const highlights = codeFeatures.lineHighlighting ? parsed.highlights : []
  const showLineNumbers = codeFeatures.lineNumbers ? parsed.showLineNumbers : false

  // Collect code content
  const codeLines: string[] = []
  let endIndex = startIndex + 1

  // Only end at a fence with the same or more backticks
  while (endIndex < lines.length) {
    const line = lines[endIndex]
    // Check if this line is a closing fence (same length or more backticks, nothing else)
    if (line.match(new RegExp(`^\`{${fenceLength},}\\s*$`))) {
      break
    }
    codeLines.push(line)
    endIndex++
  }

  if (codeFeatures.messagePreviews) {
    const preview = renderMessagePreview(lang, codeLines.join('\n'))
    if (preview !== null)
      return { html: preview, endIndex }
  }

  // Detect focus, diff, error, warning, and other markers
  const focusLines = new Set<number>()
  const diffAddLines = new Set<number>()
  const diffRemoveLines = new Set<number>()
  const errorLines = new Set<number>()
  const warningLines = new Set<number>()

  const processedLines = codeLines.map((line, index) => {
    let processedLine = line

    // Check for focus marker
    if (processedLine.includes('// [!code focus]')) {
      focusLines.add(index)
      processedLine = processedLine.replace(/\/\/ \[!code focus\]/, '').trimEnd()
    }

    // Check for diff add marker
    if (processedLine.includes('// [!code ++]')) {
      diffAddLines.add(index)
      processedLine = processedLine.replace(/\/\/ \[!code \+\+\]/, '').trimEnd()
    }

    // Check for diff remove marker
    if (processedLine.includes('// [!code --]')) {
      diffRemoveLines.add(index)
      processedLine = processedLine.replace(/\/\/ \[!code --\]/, '').trimEnd()
    }

    // Check for error marker
    if (processedLine.includes('// [!code error]')) {
      errorLines.add(index)
      processedLine = processedLine.replace(/\/\/ \[!code error\]/, '').trimEnd()
    }

    // Check for warning marker
    if (processedLine.includes('// [!code warning]')) {
      warningLines.add(index)
      processedLine = processedLine.replace(/\/\/ \[!code warning\]/, '').trimEnd()
    }

    return processedLine
  })

  const hasFocusedLines = focusLines.size > 0

  // Apply syntax highlighting to the entire code block
  const code = processedLines.join('\n')
  const theme = config.markdown?.syntaxHighlightTheme || 'github-light'
  const highlightedCode = await highlightCode(code, lang, theme)

  // Split highlighted code back into lines
  const highlightedLines = highlightedCode.split('\n')

  // Generate HTML with all features (highlighting, focus, diff, error, warning, line numbers)
  const codeHtml = highlightedLines
    // eslint-disable-next-line pickier/no-unused-vars
    .map((line, index) => {
      const lineNumber = index + 1
      const isHighlighted = highlights.includes(lineNumber)
      const isFocused = focusLines.has(index)
      const isDiffAdd = codeFeatures.diffs && diffAddLines.has(index)
      const isDiffRemove = codeFeatures.diffs && diffRemoveLines.has(index)
      const isError = codeFeatures.errorWarningMarkers && errorLines.has(index)
      const isWarning = codeFeatures.errorWarningMarkers && warningLines.has(index)

      const classes: string[] = ['line'] // Always include 'line' class
      if (isHighlighted)
        classes.push('highlighted')
      if (isFocused)
        classes.push('focused')
      if (hasFocusedLines && !isFocused)
        classes.push('dimmed')
      if (isDiffAdd)
        classes.push('diff-add')
      if (isDiffRemove)
        classes.push('diff-remove')
      if (isError)
        classes.push('has-error')
      if (isWarning)
        classes.push('has-warning')

      // Check if line already has <span class="line"> from highlighter
      // If so, merge our classes with the existing line span
      if (line.startsWith('<span class="line">')) {
        // Merge our classes with existing 'line' class
        const allClasses = classes.join(' ')
        // Replace the opening tag to include all classes
        const updatedLine = line.replace('<span class="line">', `<span class="${allClasses}">`)

        // Add line number if enabled
        if (showLineNumbers) {
          // Insert line number after opening span
          return `<span class="${classes.join(' ')}"><span class="line-number">${lineNumber}</span>${updatedLine.replace(/^<span class="[^"]*">/, '').replace(/<\/span>$/, '')}</span>`
        }

        return updatedLine
      }

      const lineClass = classes.length > 0 ? ` class="${classes.join(' ')}"` : ''

      // Add line number if enabled
      if (showLineNumbers) {
        return `<span${lineClass}><span class="line-number">${lineNumber}</span>${line}</span>`
      }

      return `<span${lineClass}>${line}</span>`
    })
    .join('\n')

  const preClasses: string[] = []
  if (showLineNumbers)
    preClasses.push('line-numbers-mode')
  if (hasFocusedLines)
    preClasses.push('has-focused-lines')

  const preClass = preClasses.length > 0 ? ` class="${preClasses.join(' ')}"` : ''
  const dataLang = lang ? ` data-lang="${lang}"` : ''
  const html = `<pre${preClass}${dataLang}><code class="language-${lang}">${codeHtml}</code></pre>`

  return { html, endIndex }
}

/**
 * Pre-process headings to extract custom anchor syntax ({#custom-id})
 * Returns the processed content with {#id} removed and a map of heading text to custom ID
 */
function preprocessCustomAnchors(content: string): { content: string, customAnchors: Map<string, string[]> } {
  const customAnchors = new Map<string, string[]>()

  const processed = content.replace(/^(#{1,6})\s+(.*?)\s*\{#([\w-]+)\}\s*$/gm, (_match, hashes, text, id) => {
    // Clean markdown formatting from key so it matches the plain text extracted from HTML
    const cleanKey = markdownHeadingText(text)
    const anchors = customAnchors.get(cleanKey) ?? []
    anchors.push(id)
    customAnchors.set(cleanKey, anchors)
    return `${hashes} ${text.trim()}`
  })

  return { content: processed, customAnchors }
}

/**
 * Extract fenced code blocks, process them with syntax highlighting,
 * and replace with HTML comment placeholders for Bun.markdown
 */
async function extractAndProcessCodeBlocks(content: string, codeBlockMap: Map<string, string>, codeFeatures: CodeBlockFeatures): Promise<string> {
  const lines = content.split('\n')
  const result: string[] = []
  let i = 0
  let placeholderIndex = 0

  while (i < lines.length) {
    const line = lines[i]

    // Check for code block start (3+ backticks at start of line)
    if (line.match(/^`{3,}/)) {
      const { html, endIndex } = await processCodeBlock(lines, i, codeFeatures)
      const placeholder = `<!--BUNPRESS_CODE_${placeholderIndex++}-->`
      codeBlockMap.set(placeholder, html)
      // Surround with blank lines so Bun.markdown treats it as block-level HTML
      result.push('')
      result.push(placeholder)
      result.push('')
      i = endIndex + 1
    }
    else {
      result.push(line)
      i++
    }
  }

  return result.join('\n')
}

/**
 * Post-process custom inline formatting that Bun.markdown doesn't handle
 */
function postProcessCustomInline(html: string): string {
  // Mark/highlight ==text==
  html = html.replace(/==(.+?)==/g, '<mark>$1</mark>')
  // Superscript ^text^
  html = html.replace(/\^(.+?)\^/g, '<sup>$1</sup>')
  // Subscript ~text~ (single tilde, not double like strikethrough)
  html = html.replace(/(?<!~)~(?!~)(.+?)(?<!~)~(?!~)/g, '<sub>$1</sub>')

  return html
}

/**
 * Post-process tables to add BunPress-specific enhanced classes and responsive wrapper
 */
function postProcessTables(
  html: string,
  enhancedStyling: boolean = true,
  responsive: boolean = true,
  alignment: boolean = true,
): string {
  // The wrapper is what makes a wide table scrollable, and the class is what
  // the theme styles — each is a documented toggle in its own right.
  if (responsive || enhancedStyling) {
    const openTag = `${responsive ? '<div class="table-responsive">\n' : ''}<table${enhancedStyling ? ' class="enhanced-table"' : ''}>`
    html = html.replace(/<table>/g, openTag)
    html = html.replace(/<\/table>/g, responsive ? '</table>\n</div>' : '</table>')
  }

  if (alignment) {
    // Convert align attributes to inline styles (Bun.markdown uses align="..." on th/td)
    html = html.replace(/<(th|td) align="(left|center|right)">/g, (_match: string, tag: string, align: string) => {
      return `<${tag} style="text-align: ${align}">`
    })

    // Add default left alignment to cells without alignment
    html = html.replace(/<(th|td)>/g, (_match: string, tag: string) => {
      return `<${tag} style="text-align: left">`
    })
  }

  return html
}

/**
 * Post-process headings to add ID attributes
 * Uses custom anchors where available, auto-generates slugs otherwise
 */
function postProcessHeadings(html: string, customAnchors: Map<string, string[]>): string {
  const usedSlugs = new Set<string>()

  return html.replace(/<h([1-6])([^>]*)>([\s\S]*?)<\/h\1>/g, (match, level, attrs, content) => {
    // Skip if already has an id
    if (attrs.includes(' id=')) return match

    // Get plain text content (strip HTML tags) for ID generation
    const plainText = content.replace(/<[^>]+>/g, '').trim()

    // Check for custom anchor
    const anchors = customAnchors.get(plainText)
    let id = anchors?.shift()

    if (!id) {
      // Auto-generate slug from text
      id = generateSlug(plainText)
    }

    id = reserveUniqueSlug(id, usedSlugs)

    return `<h${level} id="${id}"${attrs}>${content}</h${level}>`
  })
}

/**
 * Convert markdown to HTML using Bun's built-in markdown parser
 * See: https://bun.com/docs/runtime/markdown
 */
export async function markdownToHtml(markdown: string, rootDir: string = './docs', pageContext?: MarkdownPageContext): Promise<{ html: string, frontmatter: any }> {
  // Parse frontmatter
  const { frontmatter, content } = parseFrontmatter(markdown)

  // Home layout: render the hero + features grid from frontmatter, then the
  // page body (stx + markdown) below them — mirroring how VitePress renders
  // markdown beneath a home hero. Previously the body was dropped entirely.
  if (frontmatter.layout === 'home') {
    const heroHtml = await generateHero(frontmatter.hero)
    const featuresHtml = await generateFeatures(frontmatter.features)
    const bodyHtml = content.trim()
      ? await renderMarkdownBody(content, frontmatter, rootDir, pageContext)
      : ''
    const body = bodyHtml
      ? `<div class="BPHome-content"><div class="container bp-doc vp-doc">${bodyHtml}</div></div>`
      : ''
    return {
      html: heroHtml + featuresHtml + body,
      frontmatter,
    }
  }

  const html = await renderMarkdownBody(content, frontmatter, rootDir, pageContext)
  return { html, frontmatter }
}

/**
 * Render a markdown page body through the full pipeline: stx component
 * resolution + data context, stx directives, markdown features, syntax
 * highlighting, and HTML post-processing. Shared by every layout (doc, page,
 * and the body of a home page).
 */
async function renderMarkdownBody(content: string, frontmatter: any, rootDir: string, pageContext?: MarkdownPageContext): Promise<string> {
  const includeOrigins: MarkdownLinkOrigins = new Map()
  // Resolve feature toggles from config (all default to true)
  const features = (config as BunPressConfig).markdown?.features
  const featureEnabled = (key: keyof import('./types').MarkdownFeaturesConfig): boolean => {
    if (!features) return true
    const val = features[key]
    // boolean or object config — treat object as enabled
    return val === undefined || val === true || (typeof val === 'object' && val !== null)
  }

  /**
   * Read a sub-toggle such as `features.codeBlocks.lineNumbers`.
   *
   * The parent form (`codeBlocks: false`) turns the whole feature off; the
   * object form turns individual pieces off. Previously an object was only
   * ever read as "enabled" and every documented sub-toggle was inert.
   */
  const featureOption = (key: keyof import('./types').MarkdownFeaturesConfig, option: string): boolean => {
    if (!featureEnabled(key)) return false
    const val = features?.[key]
    if (typeof val !== 'object' || val === null) return true
    return (val as Record<string, unknown>)[option] !== false
  }

  // Process markdown includes first (before everything else).
  //
  // Masked, so a page documenting the include syntax shows the directive
  // instead of having it fire. Every extension below is masked for the same
  // reason: they are all plain-text patterns, and a docs page is full of
  // examples of them.
  let processedContent = featureEnabled('includes')
    ? await withCodeMasked(content, masked => processMarkdownIncludes(masked, rootDir, new Set(pageContext ? [pageContext.page.sourceFile] : []), pageContext, includeOrigins))
    : content

  // Build the stx render context: frontmatter + global data files (.data/*.json,
  // exposed as `data`) + a `site` object with high-level config. This is what
  // markdown stx directives, bound component props, and <script server> see.
  const stxContext: Record<string, any> = {
    ...frontmatter,
    data: await loadDataFiles(rootDir, (config as BunPressConfig).dataDir),
    site: {
      title: (config as BunPressConfig).title || (config as BunPressConfig).markdown?.title || '',
      description: (config as BunPressConfig).description || (config as BunPressConfig).markdown?.meta?.description || '',
      themeConfig: (config as BunPressConfig).themeConfig,
    },
  }

  // Resolve PascalCase stx components (<Callout />, <ProgressBar />, …) from the
  // components directory before anything else, so their output flows through the
  // rest of the markdown pipeline. Like Vue components in VitePress markdown.
  const componentsDir = (config as BunPressConfig).componentsDir
    ? join(process.cwd(), (config as BunPressConfig).componentsDir as string)
    : join(rootDir, '.components')
  const renderedComponents = new Map<string, string>()
  const fallbackComponentsDir = (config as BunPressConfig).fallbackComponentsDir
  processedContent = await resolveStxComponents(processedContent, componentsDir, stxContext, {
    fallbackComponentsDir: fallbackComponentsDir ? resolve(fallbackComponentsDir) : undefined,
    rendered: renderedComponents,
  })

  // Process stx template syntax in markdown (@if, @foreach, {{ }}, <script server>, etc.)
  // This allows dynamic content generation in .md files using stx directives.
  // Strip fenced code blocks before checking — code examples containing {{ }}
  // or @if are documentation, not live stx expressions.
  const contentWithoutCodeBlocks = processedContent.replace(/```[\s\S]*?```/g, '')
  const hasStxSyntax = contentWithoutCodeBlocks.includes('@if')
    || contentWithoutCodeBlocks.includes('@foreach')
    || contentWithoutCodeBlocks.includes('@for (')
    || contentWithoutCodeBlocks.includes('<script server')
    || contentWithoutCodeBlocks.includes('@include')
    || /\{\{(?!\{)\s*\w/.test(contentWithoutCodeBlocks)
  if (hasStxSyntax) {
    try {
      // Keep the static renderer isolated from unrelated package-root runtime
      // initialization and its platform-specific optional dependencies.
      const stx = await import('@stacksjs/stx/render')
      const codeSegments: string[] = []
      const maskedContent = processedContent
        .replace(/```[\s\S]*?```/g, (segment) => {
          codeSegments.push(segment)
          return `\u0000BPSTXCODE${codeSegments.length - 1}\u0000`
        })
        .replace(/`[^`\n]*`/g, (segment) => {
          codeSegments.push(segment)
          return `\u0000BPSTXCODE${codeSegments.length - 1}\u0000`
        })

      processedContent = await stx.renderString(maskedContent, stxContext, { injectCSS: false, templateOnly: true })
      processedContent = processedContent.replace(/\u0000BPSTXCODE(\d+)\u0000/g, (_, index) => codeSegments[Number(index)] ?? '')
    }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new Error(`Failed to render BunPress stx syntax: ${detail}`, { cause: error })
    }
  }

  // Extract TOC data early (before any processing that modifies headings)
  const { content: contentWithTocPlaceholder, tocHtml } = featureEnabled('inlineToc')
    ? extractTocData(processedContent, frontmatter.toc)
    : { content: processedContent, tocHtml: '' }

  // Process in order: code imports, code groups, GitHub alerts, containers, emoji, badges
  // NOTE: Links and images are processed AFTER HTML conversion to avoid conflicts
  processedContent = featureEnabled('codeImports')
    ? await withCodeMasked(contentWithTocPlaceholder, masked => processCodeImports(masked, rootDir))
    : contentWithTocPlaceholder

  // Code groups are deliberately NOT masked: the fences are their payload, so
  // hiding them would leave nothing to build tabs from.
  processedContent = featureEnabled('codeGroups')
    ? await processCodeGroups(processedContent)
    : processedContent

  processedContent = await withCodeMasked(processedContent, async (masked) => {
    let result = featureEnabled('githubAlerts') ? await processGitHubAlerts(masked) : masked
    result = featureEnabled('containers') ? await processContainers(result) : result
    result = featureEnabled('emoji') ? processEmoji(result) : result
    result = featureEnabled('badges') ? processBadges(result) : result
    return result
  })

  // Pre-process custom header anchors ({#custom-id})
  const { content: contentWithoutAnchors, customAnchors } = featureEnabled('customAnchors')
    ? preprocessCustomAnchors(processedContent)
    : { content: processedContent, customAnchors: new Map<string, string[]>() }
  processedContent = contentWithoutAnchors

  // Extract and process code blocks with syntax highlighting
  // Replace with placeholders so Bun.markdown doesn't interfere
  const codeBlockMap = new Map<string, string>()
  processedContent = featureEnabled('codeBlocks')
    ? await extractAndProcessCodeBlocks(processedContent, codeBlockMap, {
        lineHighlighting: featureOption('codeBlocks', 'lineHighlighting'),
        lineNumbers: featureOption('codeBlocks', 'lineNumbers'),
        diffs: featureOption('codeBlocks', 'diffs'),
        errorWarningMarkers: featureOption('codeBlocks', 'errorWarningMarkers'),
        messagePreviews: featureEnabled('messagePreviews'),
      })
    : processedContent

  // Use Bun's built-in markdown parser for core markdown-to-HTML conversion
  // See: https://bun.com/docs/runtime/markdown
  // markdown.parserOptions is merged last so a site can turn a GFM extension
  // off, or enable one this default set does not cover.
  const parserOptions = {
    tables: true,
    strikethrough: true,
    tasklists: true,
    autolinks: true,
    ...((config as BunPressConfig).markdown?.parserOptions ?? {}),
  }
  if (includeOrigins.size) {
    // Reference bindings span the entire expanded document. The parser does
    // not expose definition locations, so boundary markers cannot identify
    // their destination's source. Ask the native parser whether a candidate
    // label actually binds, using the same unmasked content as final parsing.
    // The probe precedes the content so an unclosed trailing HTML block
    // cannot hide it. Candidate discovery does not parse or rewrite links.
    const labels = new Set<string>()
    for (let end = processedContent.indexOf(']:'); end !== -1; end = processedContent.indexOf(']:', end + 2)) {
      for (let start = processedContent.lastIndexOf('[', end - 1); start !== -1; start = start === 0 ? -1 : processedContent.lastIndexOf('[', start - 1)) {
        const label = processedContent.slice(start + 1, end)
        if (labels.has(label))
          continue
        labels.add(label)
        if (labels.size > 256)
          throw new Error('Markdown include reference validation exceeded 256 candidate labels. Split the document or use inline links.')
        const probe = `bunpress-reference-${randomUUID()}`
        let bound = false
        Bun.markdown.render(`[${probe}][${label}]\n\n${processedContent}`, {
          link(children) {
            if (children === probe)
              bound = true
            return ''
          },
        }, parserOptions)
        if (bound)
          throw new Error('Markdown includes cannot be combined with reference definitions. Use inline links instead.')
      }
    }
  }
  let finalHtml = Bun.markdown.html(processedContent, parserOptions)

  if (pageContext)
    finalHtml = await rewriteMarkdownSourceLinks(finalHtml, pageContext, includeOrigins)

  // Restore code block placeholders with actual highlighted HTML
  for (const [placeholder, codeHtml] of codeBlockMap) {
    // Handle case where placeholder might get wrapped in <p> tags
    finalHtml = finalHtml.replace(`<p>${placeholder}</p>`, codeHtml)
    finalHtml = finalHtml.replace(placeholder, codeHtml)
  }

  // Post-process custom inline formatting (==mark==, ^sup^, ~sub~)
  if (featureEnabled('inlineFormatting')) {
    finalHtml = postProcessCustomInline(finalHtml)
  }

  // Post-process tables to add enhanced classes and responsive wrapper
  if (featureEnabled('tables')) {
    finalHtml = postProcessTables(finalHtml, featureOption('tables', 'enhancedStyling'), featureOption('tables', 'responsive'), featureOption('tables', 'alignment'))
  }

  // Post-process headings to add IDs (custom anchors or auto-generated)
  finalHtml = postProcessHeadings(finalHtml, customAnchors)

  // Inject TOC HTML if it was extracted
  if (tocHtml) {
    finalHtml = injectTocHtml(finalHtml, tocHtml)
  }

  // Process external links and images in the final HTML
  if (featureEnabled('externalLinks')) {
    if (featureOption('externalLinks', 'autoTarget') || featureOption('externalLinks', 'autoRel'))
      finalHtml = processExternalLinksHtml(finalHtml, featureOption('externalLinks', 'autoTarget'), featureOption('externalLinks', 'autoRel'))
    if (featureOption('externalLinks', 'showIcon'))
      finalHtml = addExternalLinkIcons(finalHtml)
  }
  if (featureEnabled('imageLazyLoading')) {
    finalHtml = processImagesHtml(finalHtml)
  }

  // Restore compiled client scripts/styles only after all Markdown transforms.
  // Backticks, template literals and CSS must never be parsed as prose.
  for (const [token, component] of renderedComponents) {
    finalHtml = finalHtml.replace(`<p>${token}</p>`, () => component)
    finalHtml = finalHtml.replace(token, () => component)
  }
  return finalHtml
}

/**
 * Start the BunPress documentation server
 */
export async function startServer(options: {
  port?: number
  root?: string
  watch?: boolean
  quiet?: boolean
  config?: BunPressConfig
} = {}): Promise<{ server: any, url: string, stop: () => void }> {
  const bunPressConfig = options.config || config as BunPressConfig
  const port = options.port ?? 3000
  const root = options.root || './docs'
  // Loaded once: translation files do not change per request, and reloading
  // them on every navigation would dominate dev-server response time.
  const i18n = await loadI18nTranslations(resolveI18nConfig(bunPressConfig), bunPressConfig)

  const server = Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url)
      try { decodeURIComponent(url.pathname) }
      catch { return new Response('Malformed path', { status: 400 }) }
      let path = stripConfiguredBasePath(bunPressConfig, url.pathname)

      // Serve root as index
      if (path === '/') {
        path = '/index'
      }
      // `/guide/` and `/guide` are the same page. Normalizing here means the
      // markdown lookup below only has to reason about one shape.
      else if (path.length > 1 && path.endsWith('/')) {
        path = path.replace(/\/+$/, '')
      }

      // Search index. Rebuilt per request rather than cached: in dev the docs
      // change under you, and a stale index is worse than a slightly slower
      // first search. The build writes this same payload to a static file.
      if (path === SEARCH_INDEX_PATH.replace(/\.json$/, '') || url.pathname.endsWith(SEARCH_INDEX_PATH)) {
        const index = await buildSearchIndex(root, bunPressConfig)
        return new Response(JSON.stringify(index), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        })
      }

      // Public artifacts must behave like the copied production files, including
      // standalone HTML diagrams and their JSON sources. Keep all lookups inside
      // their declared root; the new formats are served only from public/.
      const staticExtensions = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.css', '.js', '.ico', '.woff', '.woff2', '.ttf']
      try {
        const decodedPath = decodeURIComponent(stripConfiguredBasePath(bunPressConfig, url.pathname))
        if (!decodedPath.split('/').some(segment => segment.startsWith('.'))) {
          const publicRoot = resolve(root, 'public')
          const publicPath = resolve(publicRoot, `.${decodedPath}`)
          if (publicPath.startsWith(`${publicRoot}${sep}`)) {
            const candidates = /\.[^/]+$/.test(decodedPath) ? [publicPath] : [join(publicPath, 'index.html')]
            for (const candidate of candidates) {
              const file = Bun.file(candidate)
              if (await file.exists() && (await stat(candidate)).isFile())
                return new Response(file)
            }
          }
          if (staticExtensions.some(ext => decodedPath.endsWith(ext))) {
            const sourceRoot = resolve(root)
            const sourcePath = resolve(sourceRoot, `.${decodedPath}`)
            if (sourcePath.startsWith(`${sourceRoot}${sep}`)) {
              const file = Bun.file(sourcePath)
              if (await file.exists() && (await stat(sourcePath)).isFile())
                return new Response(file)
            }
          }
        }
      }
      catch {
        // A missing or malformed asset continues to the normal docs response.
      }

      // Try to serve markdown file. `/guide` resolves to `guide.md`, falling
      // back to `guide/index.md` — a section landing page is the natural way to
      // organize docs, and without the second candidate every one of them 404s.
      // With i18n on, `/es/guide` resolves the Spanish copy first and the
      // default-locale copy last, so an untranslated page still renders.
      const { locale, path: localePath } = splitLocaleFromPath(i18n, path)
      try {
        const catalog = createMarkdownPageCatalog(await findMarkdownFiles(root, bunPressConfig.srcExclude), root, i18n)
        const page = catalog.findPage(locale, localePath)
        if (page) {
          const markdown = await Bun.file(page.sourceFile).text()
          const { html, frontmatter } = await markdownToHtml(markdown, root, { page, catalog })
          const layout = frontmatter.layout || 'doc'
          const wrappedHtml = await wrapInLayout(html, bunPressConfig, localePath, layout, frontmatter, { i18n, locale, sourceFile: page.sourceFile, docsDir: root })
          return new Response(wrappedHtml, {
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        }
      }
      catch {
        return new Response('Documentation page could not be rendered', { status: 500 })
      }

      // 404 response
      return new Response(
        await wrapInLayout(
          '<h1>404 - Page Not Found</h1><p>The page you are looking for does not exist.</p>',
          bunPressConfig,
          path,
        ),
        {
          status: 404,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        },
      )
    },
  })

  const url = `http://localhost:${server.port}`
  const stop = () => server.stop()

  if (!options.quiet) {
    console.log(`\n📚 BunPress documentation server running at ${url}`)
    console.log('Press Ctrl+C to stop\n')
  }

  return { server, url, stop }
}

/**
 * CLI-friendly server start function with graceful shutdown
 */
export async function serveCLI(options: {
  port?: number
  root?: string
  watch?: boolean
  config?: BunPressConfig
} = {}): Promise<void> {
  const { stop } = await startServer(options)
  const watch = options.watch !== undefined ? options.watch : true
  const root = options.root || './docs'

  // Watch for changes
  if (watch) {
    console.log(`Watching for changes in ${root} directory...\n`)

    try {
      // Track file modification times
      const fileStats = new Map<string, number>()

      // Initialize file stats
      const glob = new Glob('**/*.{md,stx,ts,js,css,html}')
      for await (const file of glob.scan(root)) {
        try {
          const filePath = join(root, file)
          const stats = await stat(filePath)
          fileStats.set(file, stats.mtimeMs)
        }
        catch {
          // Ignore files that can't be stat'd
        }
      }

      let timeout: Timer | null = null
      const rebuildDebounced = () => {
        if (timeout)
          clearTimeout(timeout)
        timeout = setTimeout(async () => {
          console.log('File changed detected, reloading...')
          // Clear caches to pick up template, component, and data changes
          clearTemplateCache()
          clearComponentCache()
          clearDataCache()
          // The server will automatically serve the updated files on next request
          console.log('Ready for requests')
        }, 100) // Debounce 100ms
      }

      // Use file polling for simplicity
      setInterval(async () => {
        try {
          let hasChanges = false
          const currentFiles = new Set<string>()

          const glob = new Glob('**/*.{md,stx,ts,js,css,html}')
          for await (const file of glob.scan(root)) {
            currentFiles.add(file)
            try {
              const filePath = join(root, file)
              const stats = await stat(filePath)
              const lastMtime = fileStats.get(file)

              // Check if file is new or modified
              if (lastMtime === undefined || stats.mtimeMs > lastMtime) {
                hasChanges = true
                fileStats.set(file, stats.mtimeMs)
              }
            }
            catch {
              // Ignore files that can't be stat'd
            }
          }

          // Check for deleted files
          for (const trackedFile of fileStats.keys()) {
            if (!currentFiles.has(trackedFile)) {
              hasChanges = true
              fileStats.delete(trackedFile)
            }
          }

          if (hasChanges) {
            rebuildDebounced()
          }
        }
        catch {
          // Ignore errors during polling
        }
      }, 1000) // Check every second
    }
    catch (err) {
      console.error('Error setting up file watcher:', err)
    }
  }

  // Handle graceful shutdown
  process.on('SIGINT', () => {
    console.log('\nShutting down server...')
    stop()
    process.exit(0)
  })

  process.on('SIGTERM', () => {
    console.log('\nShutting down server...')
    stop()
    process.exit(0)
  })

  // Keep process alive
  await new Promise(() => {})
}

// Start server if run directly
if (import.meta.main) {
  serveCLI().catch(console.error)
}
