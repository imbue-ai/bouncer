import type { PlatformAdapter, PlatformSelectors, PostContent, QuoteContent } from '../../src/types';
// NOTE: adapters are built with esbuild bundle:false (standalone IIFE per
// manifest content_scripts entry), so we CANNOT import shared/platforms
// here — esbuild would leave `require(...)` calls that fail in the browser.
// Keep the hostname check inline. Must match the `twitter` entry in
// src/shared/platforms.ts (PLATFORM_RUNTIME.twitter.hostPattern).

/** Shape of the tweet data returned by the fiber-extractor main-world script. */
interface TweetStoreData {
  fullText: string;
  userName: string;
  userHandle: string;
  userAvatarUrl: string | null;
  postUrl: string | null;
  imageUrls: string[];
  videoThumbnailUrls: string[];
  mediaBlurred?: boolean;
  isRepost?: boolean;
  repostHeader?: string | null;
  quotedTweet?: {
    fullText: string;
    userName: string;
    userHandle: string;
    userAvatarUrl: string | null;
    imageUrls: string[];
  };
}

interface StoreResult {
  requestId: string;
  success: boolean;
  data?: TweetStoreData;
  error?: string;
}

// First path segments X reserves for its own pages, so /<segment> is never a
// profile. Lowercase; handles are matched case-insensitively.
const RESERVED_TOP_LEVEL_PATHS = new Set([
  'home', 'explore', 'search', 'notifications', 'messages', 'settings', 'i',
  'compose', 'login', 'logout', 'signup', 'tos', 'privacy', 'rules', 'jobs',
  'premium', 'premium_sign_up', 'account', 'hashtag', 'intent', 'share',
  'download', 'flow', 'bookmarks', 'lists', 'communities', 'grok', 'chat',
  'about', 'display', 'keyboard_shortcuts', 'topics', 'personalization',
  'verified-choose', 'who_to_follow', 'connect_people', 'oauth', 'jf',
]);

// X is rolling out a rewritten web app ("x-web": Relay, Tailwind, no
// data-testid hooks, no Redux store). Signed-in users move over country by
// country; logged-out pages already serve it. Only the new app stamps
// data-app-version on <html>, and it's in the server-rendered markup, so it's
// readable from document_start. Both apps are supported until the rollout ends.
const isXWebApp = () => document.documentElement.hasAttribute('data-app-version');

const LEGACY_SELECTORS: PlatformSelectors = {
  post: 'article[data-testid="tweet"]',
  sidebar: '[data-testid="sidebarColumn"]',
  sidebarContent: 'div[data-testid="sidebarColumn"] > div > div > div > div',
  primaryColumn: '[data-testid="primaryColumn"]',
  nav: 'nav[role="navigation"]',
  bottomBar: 'div[data-testid="BottomBar"]',
  mutations: '[data-testid="tweetText"]',
  textContent: '[data-testid="tweetText"]',
};

// A quoted post renders as a nested <article> inside this frame.
const XWEB_QUOTE_FRAME = '[data-slot="embedded-tweet-frame"]';
const XWEB_TEXT = 'div[dir="auto"][lang]';

// x-web timelines are <ul><li> lists. Timeline posts sit in a
// div[role=link][data-href=/<user>/status/<id>] wrapper; the permalink's main
// post has no wrapper (it isn't clickable), so match any <li> article that
// isn't a quoted post.
const XWEB_SELECTORS: PlatformSelectors = {
  post: `li article:not(${XWEB_QUOTE_FRAME} article)`,
  // `main ~ aside`: logged-out pages also render a fixed "see full profile"
  // sheet as an <aside> inside <main>, ahead of the sidebar in DOM order.
  sidebar: 'main ~ aside',
  // The sticky column of sidebar cards (it follows an empty spacer div).
  sidebarContent: 'main ~ aside > div > div:last-child',
  primaryColumn: 'main',
  nav: 'nav[role="navigation"]',
  bottomBar: '[data-bottom-bar]',
  mutations: `article ${XWEB_TEXT}`,
  textContent: `article ${XWEB_TEXT}`,
};

const STATUS_PATH_RE = /^\/[A-Za-z0-9_]{1,15}\/status\/(\d+)\/?$/;

// Assigned to `window.BouncerAdapter` only when running on an X/Twitter host
// (see the guarded assignment at the bottom of this file). On iOS both the
// Twitter and YouTube adapters are injected into every page, so each must
// claim the global slot only for its own site or they'd clobber each other.
const BouncerTwitterAdapter = class TwitterAdapter implements PlatformAdapter {
  siteId = 'twitter' as const;
  filterBoxPlacement = 'sidebar' as const;

  private _xweb = isXWebApp();
  selectors: PlatformSelectors = this._xweb ? XWEB_SELECTORS : LEGACY_SELECTORS;
  // x-web's sidebar is a sticky flex column of cards; the box joins it.
  sidebarInFlow = this._xweb;

  private _fiberExtractorReady = false;
  private _pendingStoreRequests = new Map<string, (result: StoreResult) => void>();

  constructor() {
    // Eagerly inject the fiber extractor so it's ready before the first post is processed
    this.initFiberExtractor();
    this._initFilteredPostObserver();
    if (this._xweb) {
      this._keepXWebSidebarBoxBelowSearch();
      this._watchXWebUnhides();
    }
  }

  /** x-web renders the sidebar's search field after hydration, often after
   *  the filter box was inserted, and both are sticky — so a box that lands
   *  above the search slides over it on scroll. Keep the box directly after
   *  the search wrapper whenever X (re)renders it. */
  private _keepXWebSidebarBoxBelowSearch() {
    let scheduled = false;
    const place = () => {
      scheduled = false;
      const box = document.querySelector<HTMLElement>('.filter-phrases-sidebar--in-flow');
      const column = box?.parentElement;
      if (!box || !column) return;
      const before = this.getSidebarInsertBefore(column);
      if (before !== box && box.nextSibling !== before) column.insertBefore(box, before);
    };
    new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(place);
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  _initFilteredPostObserver() {
    // Watches tweets marked data-filtered-by-extension (above viewport when filtered).
    // Fades them out once their top is 100px below the top of the viewport.
    const fadingOut = new Set<Element>();
    const scrollHandler = () => {
      const marked = document.querySelectorAll('[data-filtered-by-extension="true"]');
      for (const el of marked) {
        if (!(el instanceof HTMLElement)) continue;
        if (el.style.display === 'none' || fadingOut.has(el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.top >= 100) {
          fadingOut.add(el);
          el.style.transition = 'opacity 0.3s ease';
          el.style.opacity = '0';
          setTimeout(() => {
            el.style.display = 'none';
            if (this._xweb) this._collapseXWebRow(el);
            fadingOut.delete(el);
          }, 300);
        }
      }
    };
    window.addEventListener('scroll', scrollHandler, { passive: true });
  }

  extractPostContent(article: HTMLElement): PostContent {
    if (this._xweb) return this._extractXWebPostContent(article);

    const authorEl = article.querySelector('[data-testid="User-Name"]');
    const author = authorEl ? (authorEl.textContent ?? '') : '';

    // Handle: look for @-prefixed text in User-Name links
    const userNameLinks = article.querySelectorAll('[data-testid="User-Name"] a[role="link"]');
    let handle = '';
    userNameLinks.forEach(link => {
      const linkText = link.textContent ?? '';
      if (linkText.startsWith('@')) handle = linkText;
    });

    // Avatar — require [src] to skip unloaded placeholders; try multiple patterns
    const avatarImg = article.querySelector('[data-testid="Tweet-User-Avatar"] img[src*="twimg.com"]')
      || article.querySelector('[data-testid="Tweet-User-Avatar"] img[src]')
      || article.querySelector('img[src*="profile_images"]');
    const avatarSrc = (avatarImg as HTMLImageElement | null)?.src || '';
    const avatarUrl = (avatarSrc && !avatarSrc.startsWith('data:') && avatarSrc !== '') ? avatarSrc : null;

    // Timestamp text
    const timeEl = article.querySelector('time');
    const timeText = timeEl ? timeEl.textContent : null;

    const tweetTextEls = article.querySelectorAll('[data-testid="tweetText"]');
    const textParts: string[] = [];
    tweetTextEls.forEach((el, index) => {
      const raw = el.textContent?.replace(/\s+/g, ' ').trim();
      if (raw) {
        if (index === 0) {
          textParts.push(raw);
        } else {
          textParts.push(`[Quoted: ${raw}]`);
        }
      }
    });
    const text = textParts.join(' ');

    // Main tweet text as HTML (preserves links, emojis, formatting)
    const mainTextEl = tweetTextEls[0];
    const textHtml = mainTextEl ? mainTextEl.innerHTML : '';

    // Quote tweet — extract full metadata from the quote card container
    let quote: QuoteContent | null = null;
    if (tweetTextEls.length > 1) {
      const quoteTextEl = tweetTextEls[1];
      // The quote card is the nearest ancestor with role="link"
      const quoteCard = quoteTextEl.closest('[role="link"]');

      let qAuthor = '', qHandle = '', qAvatarUrl: string | null = null, qTimeText: string | null = null;
      if (quoteCard) {
        // Author and handle from User-Name inside the quote card
        const qUserName = quoteCard.querySelector('[data-testid="User-Name"]');
        if (qUserName) {
          const qNameLinks = qUserName.querySelectorAll('a[role="link"]');
          qNameLinks.forEach(link => {
            const qLinkText = link.textContent ?? '';
            if (qLinkText.startsWith('@')) {
              qHandle = qLinkText;
            }
          });
          // Display name: text before the handle
          const fullText = qUserName.textContent || '';
          if (qHandle) {
            const idx = fullText.indexOf(qHandle);
            if (idx > 0) qAuthor = fullText.substring(0, idx);
          } else {
            qAuthor = fullText;
          }
        }
        // Avatar
        const qAvatarImg = quoteCard.querySelector('[data-testid="Tweet-User-Avatar"] img[src]')
          || quoteCard.querySelector('img[src*="profile_images"]');
        const qSrc = (qAvatarImg as HTMLImageElement | null)?.src || '';
        qAvatarUrl = (qSrc && !qSrc.startsWith('data:')) ? qSrc : null;

        // Timestamp
        const qTime = quoteCard.querySelector('time');
        qTimeText = qTime ? qTime.textContent : null;
      }

      quote = {
        textHtml: quoteTextEl.innerHTML,
        author: qAuthor,
        handle: qHandle,
        avatarUrl: qAvatarUrl,
        timeText: qTimeText,
      };
    }

    const postUrl = this.getPostUrl(article);
    const { imageUrls, hasPotentialMedia } = this._extractMedia(article);
    const repostHeader = this._getRepostHeader(article);

    // The quote card's own media (also in imageUrls), so xstream can tell a
    // quote tweet's images from the quoted tweet's.
    const quoteCardEl = tweetTextEls.length > 1 ? tweetTextEls[1].closest('[role="link"]') : null;
    const quotedImageUrls = quoteCardEl ? this._mediaUrls(quoteCardEl).filter(u => imageUrls.includes(u)) : [];

    return {
      text, author, handle, avatarUrl, timeText, textHtml, quote, postUrl, imageUrls, quotedImageUrls,
      hasMediaContainer: hasPotentialMedia,
      isRepost: repostHeader !== null,
      repostHeader,
      hasVideo: this._detectVideo(article),
    };
  }

  /** True when `el` belongs to a post quoted inside `article` rather than to
   *  `article`'s own post. x-web only. */
  private _inXWebQuote(article: Element, el: Element): boolean {
    const frame = el.closest(XWEB_QUOTE_FRAME);
    return !!frame && article.contains(frame);
  }

  /** Author name, handle, avatar and timestamp from an x-web post header.
   *  `scope` is the post's article, or a quote frame for the quoted post. */
  private _extractXWebHeader(scope: Element, ownOnly: boolean) {
    const own = (el: Element) => !ownOnly || !this._inXWebQuote(scope, el);
    const header = Array.from(scope.querySelectorAll('[data-anchor-to-hovered-child]')).find(own);
    let author = '', handle = '', avatarUrl: string | null = null;
    if (header) {
      author = header.querySelector('a div[dir="auto"]')?.textContent?.trim() ?? '';
      for (const span of header.querySelectorAll('a span')) {
        const t = span.textContent?.trim() ?? '';
        if (t.startsWith('@')) { handle = t; break; }
      }
      // First profile image is the avatar; an org-affiliation badge (also a
      // profile_images src) follows the display name.
      const src = header.querySelector<HTMLImageElement>('img[src*="profile_images"]')?.src || '';
      avatarUrl = src && !src.startsWith('data:') ? src : null;
    }
    const statusLink = this._xwebStatusLinks(scope, ownOnly)[0];
    return { author, handle, avatarUrl, timeText: statusLink?.textContent?.trim() || null };
  }

  /** Anchors pointing at a bare /<user>/status/<id> path (the timestamp link),
   *  excluding /photo/N, /analytics and the like. */
  private _xwebStatusLinks(scope: Element, ownOnly: boolean): HTMLAnchorElement[] {
    return Array.from(scope.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"]')).filter(a => {
      if (ownOnly && this._inXWebQuote(scope, a)) return false;
      try {
        return STATUS_PATH_RE.test(new URL(a.href, location.href).pathname);
      } catch {
        return false;
      }
    });
  }

  private _extractXWebPostContent(article: HTMLElement): PostContent {
    const { author, handle, avatarUrl, timeText } = this._extractXWebHeader(article, true);

    const textEls = Array.from(article.querySelectorAll<HTMLElement>(XWEB_TEXT));
    const mainTextEl = textEls.find(el => !this._inXWebQuote(article, el));
    const quoteFrame = article.querySelector(XWEB_QUOTE_FRAME);
    const quoteTextEl = quoteFrame?.querySelector<HTMLElement>(XWEB_TEXT) ?? null;

    const clean = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
    const textParts: string[] = [];
    if (clean(mainTextEl)) textParts.push(clean(mainTextEl));
    if (clean(quoteTextEl)) textParts.push(`[Quoted: ${clean(quoteTextEl)}]`);

    let quote: QuoteContent | null = null;
    if (quoteFrame) {
      const q = this._extractXWebHeader(quoteFrame, false);
      quote = {
        textHtml: quoteTextEl?.innerHTML ?? '',
        author: q.author,
        handle: q.handle,
        avatarUrl: q.avatarUrl,
        timeText: q.timeText,
      };
    }

    const { imageUrls, hasPotentialMedia } = this._extractMedia(article);
    // TODO(x-web): repost ("<name> reposted") headers haven't been observed in
    // the new app yet — logged-out profiles don't render them.
    return {
      text: textParts.join(' '),
      author, handle, avatarUrl, timeText,
      textHtml: mainTextEl?.innerHTML ?? '',
      quote,
      postUrl: this.getPostUrl(article),
      imageUrls,
      hasMediaContainer: hasPotentialMedia,
      isRepost: false,
      repostHeader: null,
      hasVideo: this._detectVideo(article),
    };
  }

  private _extractMedia(article: HTMLElement): { imageUrls: string[]; hasPotentialMedia: boolean } {
    const imageUrls = this._mediaUrls(article);

    const hasMediaContainer = article.querySelector(this._xweb
      // x-web: media press target, photo permalink, video thumbnail.
      ? '[data-press-control], a[href*="/photo/"], img[alt="Video thumbnail"]'
      : '[data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="card.wrapper"]'
    ) !== null;


    const imgElements = article.querySelectorAll('img');
    const hasLargeImages = Array.from(imgElements).some(img => {
      const src = img.src || '';
      if (src.includes('profile_images') || src.includes('emoji') || src.includes('hashflag')) {
        return false;
      }
      if (src.includes('pbs.twimg.com') && !src.includes('profile')) {
        return true;
      }
      const width = img.naturalWidth || img.width || parseInt(img.getAttribute('width') || '0') || 0;
      const height = img.naturalHeight || img.height || parseInt(img.getAttribute('height') || '0') || 0;
      return width > 200 || height > 200;
    });

    const hasPotentialMedia = hasMediaContainer || hasLargeImages || article.querySelectorAll('video').length > 0;
    return { imageUrls, hasPotentialMedia };
  }

  /** A repost renders a socialContext header ("<name> reposted") that links to
   *  the reposter's profile. Other socialContext variants are either not links
   *  ("Pinned") or link under /i/ ("Posted in <community>"), so an ancestor
   *  anchor to a profile path distinguishes reposts without locale-dependent
   *  text matching. Returns the header text verbatim (locale-correct), or
   *  null when the post is not a repost. */
  private _getRepostHeader(article: HTMLElement): string | null {
    const socialContext = article.querySelector('[data-testid="socialContext"]');
    const link = socialContext?.closest('a[href]');
    if (!link) return null;
    const href = link.getAttribute('href') || '';
    if (!href.startsWith('/') || href.startsWith('/i/')) return null;
    return socialContext?.textContent?.replace(/\s+/g, ' ').trim() || 'Reposted';
  }

  private _detectVideo(article: HTMLElement): boolean {
    return article.querySelector('[data-testid="videoPlayer"], video') !== null;
  }

  shouldProcessCurrentPage() {
    return this._isCorePage() || this.isExtendedPage();
  }

  /** The pages filtering originally ran on: Home (For you / Following),
   *  permalinks, Explore and Search. Governed by the core pause flag. */
  private _isCorePage() {
    const path = window.location.pathname;

    if ((path === '/home' || path === '/') && this._isHomeTab()) {
      return true;
    }

    if (/^\/.+\/status\/\d+/.test(path)) {
      return true;
    }

    if (path === '/explore' || path.startsWith('/search')) {
      return true;
    }

    return false;
  }

  /** Other tweet timelines — profiles, lists, bookmarks, communities, mentions,
   *  and pinned list/community tabs on Home. They share the extended pause
   *  flag, which defaults to paused. */
  isExtendedPage() {
    if (this._isCorePage()) return false;
    const path = window.location.pathname.replace(/\/+$/, '') || '/';

    if (path === '/home' || path === '/') return this._selectedHomeTabIndex() >= 2;
    if (path === '/i/bookmarks' || path === '/notifications/mentions') return true;
    // X now redirects bookmarks to its History page; cover its tabs too.
    if (/^\/i\/history(?:\/[a-z_]+)?$/.test(path)) return true;
    if (/^\/i\/lists\/\d+$/.test(path)) return true;
    if (/^\/i\/communities\/\d+$/.test(path)) return true;

    // Profile timelines: /<handle> and its tweet tabs. /media is a thumbnail
    // grid with no tweet cells, so it's left out.
    const m = path.match(/^\/([A-Za-z0-9_]{1,15})(?:\/(with_replies|highlights|articles|likes))?$/);
    return !!m && !RESERVED_TOP_LEVEL_PATHS.has(m[1].toLowerCase());
  }

  /** Index of the selected tab in Home's tablist, or -1 when it isn't
   *  rendered yet. See _isHomeTab for why dialog tablists are skipped. */
  private _selectedHomeTabIndex() {
    const tabBar = Array.from(document.querySelectorAll('[role="tablist"]'))
      .find(el => !el.closest('[role="dialog"]'));
    if (!tabBar) return -1;
    const tabs = tabBar.querySelectorAll('[role="tab"]');
    for (let i = 0; i < tabs.length; i++) {
      if (tabs[i].getAttribute('aria-selected') === 'true') return i;
    }
    return -1;
  }

  private _isHomeTab() {
    const path = window.location.pathname;
    if (path !== '/home' && path !== '/') {
      return false;
    }

    // Skip tablists inside dialogs: while the composer is open it renders an
    // empty tablist that precedes the home one in document order. Closing the
    // composer briefly routes to /home before X's "Save post?" sheet pushes
    // /compose/post back, and matching the dialog's tablist there would tear
    // down the filter UI.
    const tabBar = Array.from(document.querySelectorAll('[role="tablist"]'))
      .find(el => !el.closest('[role="dialog"]'));
    if (!tabBar) return false;

    // The "For you" and "Following" tabs are always the first two in the
    // home tablist regardless of UI language (pinned lists/communities come
    // after), so match by position rather than tab text — text matching
    // breaks on non-English locales (e.g. Korean 추천/팔로잉). Keep the
    // English text match as a fallback in case the tab order ever changes.
    const tabs = tabBar.querySelectorAll('[role="tab"]');
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i];
      if (tab.getAttribute('aria-selected') !== 'true') {
        continue;
      }
      const tabText = tab.textContent?.toLowerCase() || '';
      if (i < 2 || tabText.includes('for you') || tabText.includes('following')) {
        return true;
      }
    }

    return false;
  }

  isPermalinkView() {
    return /^\/.+\/status\/\d+/.test(window.location.pathname);
  }

  isMainPost(article: HTMLElement) {
    if (!this.isPermalinkView()) {
      return false;
    }
    // Identify the main post by status id — locale-independent (the old
    // aria-label="Timeline: Conversation" selector broke on non-English
    // locales and mis-identified the ancestor tweet as main on reply
    // permalinks). Replies' and ancestors' timestamps link to their own
    // status ids; the main post's timestamp links to the page's own status
    // on desktop, and isn't a link at all on mobile web (the iOS app's
    // WKWebView) — so an article with no status link is also the main post.
    const pageStatusId = window.location.pathname.match(/\/status\/(\d+)/)?.[1];
    if (!pageStatusId) return false;
    // Check every <time>, not just the first: a quoted tweet embeds its own
    // <time>, which precedes the main timestamp in DOM order on desktop.
    // x-web has no <time>; its timestamp is a bare status link.
    const hrefs = this._xweb
      ? this._xwebStatusLinks(article, true).map(a => a.href)
      : Array.from(article.querySelectorAll('time'), time => time.closest('a')?.href);
    let sawStatusLink = false;
    for (const href of hrefs) {
      const id = href?.match(/\/status\/(\d+)/)?.[1];
      if (!id) continue;
      sawStatusLink = true;
      if (id === pageStatusId) return true;
    }
    return !sawStatusLink;
  }

  getPostUrl(article: HTMLElement) {
    if (this._xweb) {
      const link = this._xwebStatusLinks(article, true)[0];
      if (link) return link.href;
      // Timeline posts' clickable wrapper carries the permalink too.
      const href = article.parentElement?.closest('[role="link"][data-href]')?.getAttribute('data-href');
      return href ? new URL(href, location.origin).href : null;
    }
    const timeLink = article.querySelector('time')?.closest('a');
    return (timeLink as HTMLAnchorElement | null)?.href || null;
  }

  getPostContentKey(article: HTMLElement) {
    return this.getPostUrl(article) || article.querySelector(this.selectors.textContent)?.textContent?.substring(0, 200) || '';
  }

  /** Photo, video-poster and video-thumbnail URLs under `root`, deduped. */
  _mediaUrls(root: Element): string[] {
    const urls: string[] = [];
    const add = (url: string) => { if (url && !urls.includes(url)) urls.push(url); };
    root.querySelectorAll('img[src*="pbs.twimg.com/media"]').forEach(img => {
      const src = (img as HTMLImageElement).src;
      add(src.includes('?') ? src.split('?')[0] + '?format=jpg&name=medium' : src);
    });
    root.querySelectorAll('video[poster]').forEach(video => add((video as HTMLVideoElement).poster));
    root.querySelectorAll('img[src*="pbs.twimg.com/ext_tw_video_thumb"], img[src*="pbs.twimg.com/amplify_video_thumb"]')
      .forEach(img => add((img as HTMLImageElement).src));
    return urls;
  }

  getPostContainer(article: HTMLElement): HTMLElement {
    if (this._xweb) return article.closest<HTMLElement>('li') || article;
    return article.closest<HTMLElement>('[data-testid="cellInnerDiv"]') || article;
  }

  /** x-web: signed-in sidebars pin the search field (its own sticky
   *  wrapper) at the top of the card column; the box goes right below it. */
  getSidebarInsertBefore(sidebarContent: Element): Node | null {
    const search = this.getSearchForm();
    const searchWrapper = search
      ? Array.from(sidebarContent.children).find(child => child.contains(search))
      : undefined;
    return searchWrapper ? searchWrapper.nextSibling : sidebarContent.firstChild;
  }

  getContextMenuTarget(article: HTMLElement): HTMLElement {
    // x-web pads the post's wrapper (12px 16px) around the <article>.
    if (this._xweb) return article.parentElement?.closest<HTMLElement>('li > div') ?? article;
    return article;
  }

  hidePost(article: HTMLElement) {
    const element = this.getPostContainer(article);
    this._hideCell(element);
    // TODO(x-web): thread continuations aren't detected in the new app yet.
    if (this._xweb) return;

    // Also hide threaded replies that follow this tweet
    let sibling = element.nextElementSibling as HTMLElement | null;
    while (sibling) {
      if (!this._isReplyInThread(sibling)) break;
      this._hideCell(sibling);
      sibling = sibling.nextElementSibling as HTMLElement | null;
    }
  }

  threadContinuesBelow(cellInnerDiv: Element): boolean {
    const next = cellInnerDiv.nextElementSibling;
    return this._continuesThread(cellInnerDiv) || (next !== null && this._isReplyInThread(next));
  }

  /** x-web's timeline is virtualized: rows are absolutely positioned from
   *  cached sizes, so a hidden row leaves a gap until the page-world
   *  extractor zeroes its size in the virtualizer. */
  private _collapseXWebRow(row: HTMLElement) {
    if (row.tagName !== 'LI' || !row.hasAttribute('data-index')) return;
    this._addXWebHiddenRule(row);
    row.setAttribute('data-ff-collapse', '');
    document.dispatchEvent(new CustomEvent('ff-xweb-collapse-rows'));
  }

  /** The virtualizer unmounts offscreen rows and re-creates them (losing our
   *  inline display:none) when they scroll back in. A re-created hidden row
   *  would mount at full height, be measured, then collapse again when we
   *  re-hide it — a size swing above the viewport that jolts scrolling up.
   *  A stylesheet rule keyed on the post's permalink hides the re-created
   *  row from its first frame, so it's measured at 0 and never swings. */
  private _xwebHiddenHrefs = new Set<string>();
  private _xwebHiddenStyle: HTMLStyleElement | null = null;

  private _postHref(row: Element): string | null {
    return Array.from(row.querySelectorAll('[data-href]'))
      .find(el => !el.matches(XWEB_QUOTE_FRAME))?.getAttribute('data-href') ?? null;
  }

  private _addXWebHiddenRule(row: HTMLElement) {
    const href = this._postHref(row);
    if (!href || this._xwebHiddenHrefs.has(href)) return;
    this._xwebHiddenHrefs.add(href);
    this._writeXWebHiddenRules();
  }

  private _writeXWebHiddenRules() {
    if (!this._xwebHiddenStyle?.isConnected) {
      this._xwebHiddenStyle = document.createElement('style');
      (document.head || document.documentElement).appendChild(this._xwebHiddenStyle);
    }
    const targets = Array.from(this._xwebHiddenHrefs, h => `[data-href="${CSS.escape(h)}"]`).join(', ');
    this._xwebHiddenStyle.textContent = targets
      ? `main ul > li:has(:is(${targets}):not(${XWEB_QUOTE_FRAME})) { display: none; }`
      : '';
  }

  /** Un-hiding (show anyway, phrase removal, pause) clears the row's
   *  data-filtered-by-extension: drop its rule so the row can show, then have
   *  the page-world extractor give the virtualizer its real height back. */
  private _watchXWebUnhides() {
    new MutationObserver(mutations => {
      const restored: HTMLElement[] = [];
      for (const m of mutations) {
        const row = m.target as HTMLElement;
        if (row.tagName !== 'LI' || row.dataset.filteredByExtension) continue;
        const href = this._postHref(row);
        if (href) this._xwebHiddenHrefs.delete(href);
        restored.push(row);
      }
      if (restored.length === 0) return;
      this._writeXWebHiddenRules();
      for (const row of restored) row.setAttribute('data-ff-restore', '');
      document.dispatchEvent(new CustomEvent('ff-xweb-restore-rows'));
    }).observe(document.documentElement, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-filtered-by-extension'],
    });
  }

  _hideCell(element: HTMLElement) {
    const rect = element.getBoundingClientRect();
    element.dataset.filteredByExtension = 'true';
    if (rect.bottom > 0) {
      // Overlaps the viewport or is below it — hide immediately
      element.style.display = 'none';
      if (this._xweb) this._collapseXWebRow(element);
    }
    // If entirely above viewport, just mark it; the scroll handler will hide it
    // once its top is 100px below the top of the viewport
  }

  /**
   * Detect if a cellInnerDiv is a threaded reply to the tweet above it: the
   * row above the avatar (article > div:last-child > div > div:first-child >
   * div) holds the thread line coming down from the tweet above, so it has 2
   * children instead of 1. div:last-child, not nth-child(2): the article's
   * leading empty div is only there on some tweets.
   */
  _isReplyInThread(cellInnerDiv: Element) {
    const article = cellInnerDiv.querySelector(this.selectors.post);
    if (!article) return false;

    const col = article.querySelector(':scope > div:last-child > div > div:first-child > div');
    return col !== null && col.children.length === 2;
  }

  /**
   * Detect if a cellInnerDiv's tweet continues into a threaded reply below it:
   * its avatar column has the thread line under the avatar. Unlike checking
   * the next cell with _isReplyInThread, this works before X renders the reply.
   */
  _continuesThread(cellInnerDiv: Element) {
    const article = cellInnerDiv.querySelector(this.selectors.post);
    if (!article) return false;

    const avatarCol = article.querySelector(':scope > div:last-child > div > div:last-child > div:first-child');
    return avatarCol !== null && avatarCol.children.length > 1;
  }

  getThemeMode(): 'light' | 'dim' | 'dark' {
    // x-web may leave <body> transparent and paint <html> or the main
    // column, so take the first opaque background there.
    const bgColor = this._xweb
      ? [document.body, document.documentElement, document.querySelector('main')]
        .map(el => (el ? window.getComputedStyle(el).backgroundColor : ''))
        .find(c => /^rgb\(/.test(c) || /^rgba\(.*,\s*(?!0\))[\d.]+\)$/.test(c)) ?? ''
      : window.getComputedStyle(document.body).backgroundColor;
    const match = this._xweb
      ? bgColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
      : bgColor.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
    if (match) {
      const [, r, g, b] = match.map(Number);
      if (r > 200 && g > 200 && b > 200) {
        return 'light';
      }
      if (b > r && r < 50) {
        return 'dim';
      }
      return 'dark';
    }
    return 'dark';
  }

  /**
   * Inject the main-world script that reads Twitter's Redux store.
   * Content scripts run in an isolated world and can't access __reactFiber$ or the store,
   * so we inject into the page context and communicate via CustomEvent.
   */
  private initFiberExtractor() {
    if (this._fiberExtractorReady) return;
    this._fiberExtractorReady = true;

    // iOS (WKWebView in-app mode) injects fiber-extractor.js as a WKUserScript
    // in the page's main world from the native side — `chrome.runtime.getURL`
    // would return an unhandled `feedfilter://` URL here, and a `<script src>`
    // load would silently fail. The chrome-extension path needs the on-demand
    // injection because manifest.json doesn't list the extractor as a
    // content_script (it has to land in the page world, not the isolated
    // world). We still need the cross-world result listener set up below in
    // both cases.
    const isInApp = typeof chrome !== 'undefined' && chrome._polyfilled;
    if (!isInApp) {
      const script = document.createElement('script');
      script.src = chrome.runtime.getURL('adapters/twitter/fiber-extractor.js');
      (document.head || document.documentElement).appendChild(script);
      script.onload = () => script.remove();
    }

    // Listen for store data results
    document.addEventListener('ff-tweet-data-result', (e) => {
      try {
        const detail = (e as CustomEvent).detail as string;
        const result: StoreResult = JSON.parse(detail) as StoreResult;
        const resolve = this._pendingStoreRequests.get(result.requestId);
        if (resolve) {
          this._pendingStoreRequests.delete(result.requestId);
          resolve(result);
        }
      } catch (err) {
        console.log('[Bouncer][Store] Parse error:', err);
      }
    });
  }

  /**
   * Extract post content from Twitter's Redux store.
   * Combines store extraction and normalization into a single adapter method.
   */
  async extractPostContentFromStore(article: HTMLElement): Promise<PostContent | null> {
    if (this._xweb) return this._extractXWebFromStore(article);
    const storeData = await this._extractTweetDataFromStore(article);
    if (!storeData) return null;
    const content = this._normalizeStoreData(storeData);
    // The DOM socialContext header catches reposts whose timeline entry
    // resolves straight to the original tweet (no wrapper entity), and is
    // locale-correct where the store path synthesizes English. The DOM video
    // check catches players the store's media entities miss.
    const domRepostHeader = this._getRepostHeader(article);
    if (domRepostHeader !== null) {
      content.isRepost = true;
      content.repostHeader = domRepostHeader;
    }
    content.hasVideo = content.hasVideo || this._detectVideo(article);
    return content;
  }

  /** x-web: read the tweet's Relay record (the extractor keys it by status
   *  id), falling back to the DOM. Never returns null — the extension skips
   *  posts whose store lookup keeps failing. */
  /** x-web: resolves once the page-world extractor is listening, or after
   *  1.5s so a missing extractor degrades to DOM extraction. Without this the
   *  first posts on a page race the extractor's injection and fall back to
   *  the DOM, which truncates long and quoted text. */
  private _xwebExtractorReady: Promise<void> | null = null;

  private _waitForXWebExtractor(): Promise<void> {
    this._xwebExtractorReady ??= new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        document.removeEventListener('ff-extractor-ready', done);
        resolve();
      };
      const timer = setTimeout(done, 1500);
      document.addEventListener('ff-extractor-ready', done);
      document.dispatchEvent(new CustomEvent('ff-extractor-ping'));
    });
    return this._xwebExtractorReady;
  }

  private async _extractXWebFromStore(article: HTMLElement): Promise<PostContent> {
    await this._waitForXWebExtractor();
    const restId = this.getPostUrl(article)?.match(/\/status\/(\d+)/)?.[1];
    const storeData = restId ? await this._extractTweetDataFromStore(article, restId) : null;
    if (!storeData) return this.extractPostContent(article);
    const content = this._normalizeStoreData(storeData);
    content.hasVideo = content.hasVideo || this._detectVideo(article);
    return content;
  }

  /**
   * Extract tweet data from X's Redux store (or x-web's Relay store, when
   * `relayTweetId` is given) via the injected main-world script.
   * Returns a Promise that resolves to store data or null (on timeout/error).
   */
  private _extractTweetDataFromStore(article: HTMLElement, relayTweetId?: string): Promise<unknown> {
    const cellInnerDiv = relayTweetId
      ? article
      : article.closest<HTMLElement>('[data-testid="cellInnerDiv"]') || article;
    if (relayTweetId) cellInnerDiv.setAttribute('data-ff-tweet-id', relayTweetId);
    const requestId = 'ff-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this._pendingStoreRequests.delete(requestId);
        console.log('[Bouncer][Store] Request timed out for', requestId);
        resolve(null);
      }, 200);

      this._pendingStoreRequests.set(requestId, (result) => {
        clearTimeout(timeout);
        if (result.success && result.data) {
          resolve(result.data);
        } else {
          console.log('[Bouncer][Store] Extraction failed:', result.error);
          resolve(null);
        }
      });

      cellInnerDiv.setAttribute('data-ff-request', requestId);
      document.dispatchEvent(new CustomEvent('ff-extract-tweet-data'));
    });
  }

  /**
   * Convert Redux store data into the same shape as extractPostContent returns.
   */
  private _normalizeStoreData(storeData: unknown): PostContent {
    const data = storeData as TweetStoreData;

    const allImageUrls = [
      ...(data.imageUrls || []),
      ...(data.videoThumbnailUrls || []),
    ];

    // Build quote object if quoted tweet exists
    let quote: QuoteContent | null = null;
    if (data.quotedTweet) {
      const qt = data.quotedTweet;
      quote = {
        textHtml: '', // Store doesn't have HTML formatting; DOM fallback will provide this
        author: qt.userName || '',
        handle: qt.userHandle || '',
        avatarUrl: qt.userAvatarUrl || null,
        timeText: null,
      };
    }

    const author = data.userName || '';
    const handle = data.userHandle || '';
    const text = data.quotedTweet
      ? data.fullText + ' [Quoted: ' + data.quotedTweet.fullText + ']'
      : data.fullText;

    // Merge quoted tweet images
    if (data.quotedTweet?.imageUrls?.length) {
      allImageUrls.push(...data.quotedTweet.imageUrls);
    }

    return {
      text,
      author,
      handle,
      avatarUrl: data.userAvatarUrl || null,
      timeText: null, // Not available in store
      textHtml: '', // Store has plain text; DOM provides HTML
      quote,
      postUrl: data.postUrl || null,
      imageUrls: allImageUrls,
      quotedImageUrls: data.quotedTweet?.imageUrls?.length ? [...data.quotedTweet.imageUrls] : undefined,
      hasMediaContainer: allImageUrls.length > 0,
      fromStore: true,
      mediaBlurred: data.mediaBlurred || false,
      isRepost: data.isRepost || false,
      repostHeader: data.repostHeader || null,
      hasVideo: (data.videoThumbnailUrls || []).length > 0,
    };
  }

  cleanupFilteredPostHtml(tweetContent: HTMLElement, imageUrls: string[]) {
    // Remove any hidden state from the injected post
    const cell = tweetContent.querySelector<HTMLElement>(this._xweb ? 'li' : '[data-testid="cellInnerDiv"]');
    if (cell) {
      cell.style.display = '';
      cell.style.position = 'relative';
      cell.style.top = 'auto';
      cell.removeAttribute('data-filtered-by-extension');
    }
    const articles = tweetContent.querySelectorAll('article');
    articles.forEach(art => {
      art.style.display = '';
      art.style.opacity = '1';
      art.style.transform = '';
      art.classList.remove('ff-pending');
      art.removeAttribute('data-filtered-by-extension');
      const bar = art.querySelector('.post-verification-bar');
      if (bar) bar.remove();
    });

    // Find the media section container
    const firstMediaElement = tweetContent.querySelector(this._xweb
      ? '[data-press-control], img[src*="pbs.twimg.com/media"], video'
      : '[data-testid="tweetPhoto"], [data-testid="videoPlayer"], img[src*="pbs.twimg.com/media"], video');
    let mediaInsertionPoint: Element | null = null;

    if (firstMediaElement) {
      let container: Element = firstMediaElement;
      while (container.parentElement && !container.parentElement.matches('article, [data-testid="tweet"]')) {
        if (container.parentElement.querySelector('[data-testid="tweetPhoto"], [data-testid="videoPlayer"]') === container ||
            container.parentElement.children.length <= 2) {
          container = container.parentElement;
        } else {
          break;
        }
      }
      mediaInsertionPoint = container;
    }

    // Remove all broken media elements
    const brokenImages = tweetContent.querySelectorAll('img[src*="pbs.twimg.com/media"], img[src*="pbs.twimg.com/ext_tw_video_thumb"], img[src*="pbs.twimg.com/amplify_video_thumb"]');
    brokenImages.forEach(img => img.remove());
    const videos = tweetContent.querySelectorAll('video');
    videos.forEach(video => video.remove());
    const mediaContainers = tweetContent.querySelectorAll(this._xweb
      ? '[data-press-control]'
      : '[data-testid="tweetPhoto"], [data-testid="videoPlayer"]');
    mediaContainers.forEach(c => c.remove());

    // Insert fresh images at original media location
    if (imageUrls && imageUrls.length > 0) {
      const newMediaContainer = document.createElement('div');
      newMediaContainer.className = 'slop-media-container';
      imageUrls.forEach(url => {
        const img = document.createElement('img');
        img.src = url;
        img.className = 'slop-media-image';
        img.loading = 'lazy';
        newMediaContainer.appendChild(img);
      });

      if (mediaInsertionPoint && mediaInsertionPoint.parentElement) {
        mediaInsertionPoint.parentElement.insertBefore(newMediaContainer, mediaInsertionPoint);
        mediaInsertionPoint.remove();
      } else {
        const article = tweetContent.querySelector('article');
        if (article) {
          article.appendChild(newMediaContainer);
        } else {
          tweetContent.appendChild(newMediaContainer);
        }
      }
    } else if (mediaInsertionPoint) {
      mediaInsertionPoint.remove();
    }
  }

  getShareButton(article: HTMLElement): HTMLElement | null {
    // x-web tags every action-bar button, share included.
    if (this._xweb) return article.querySelector<HTMLElement>('[data-engagement-action="share"]');
    // Fast path: English UI.
    const byLabel = article.querySelector<HTMLElement>('button[aria-label="Share post"]');
    if (byLabel) return byLabel;
    // Locale-independent fallback: the share button carries no data-testid
    // (unlike reply/retweet/like/bookmark) and sits last in the tweet's
    // [role="group"] action bar. Anchor the group via the reply button so
    // we don't match other role="group" widgets (e.g. media controls).
    const group = article.querySelector('[data-testid="reply"]')?.closest('[role="group"]');
    if (!group) return null;
    const buttons = Array.from(group.querySelectorAll<HTMLElement>('button'));
    const untagged = buttons.filter(b => !b.dataset.testid);
    return untagged[untagged.length - 1] || buttons[buttons.length - 1] || null;
  }

  insertActionButton(article: HTMLElement, button: HTMLElement): void {
    const shareBtn = this.getShareButton(article);
    if (!shareBtn) return;
    button.classList.add('ff-why-annoying-btn--x');
    // Flex wrapper vertically centers the button within the action bar.
    const wrapper = document.createElement('div');
    wrapper.className = 'ff-why-annoying-wrapper--x';
    wrapper.appendChild(button);

    // x-web's share button sits beside bookmark in the action bar's trailing
    // cluster; going up two levels would add a column to the bar.
    if (shareBtn.matches('[data-engagement-action]')) {
      wrapper.classList.add('ff-why-annoying-wrapper--xweb');
      shareBtn.insertAdjacentElement('afterend', wrapper);
    } else if (shareBtn.closest('[role="group"], [data-testid="tweet"]')) {
      shareBtn.parentElement?.parentElement?.insertAdjacentElement('afterend', wrapper);
    } else {
      shareBtn.insertAdjacentElement('afterend', wrapper);
    }
  }

  getSearchForm(): HTMLElement | null {
    // role="search" is locale-independent; keep the English aria-label as
    // a fallback in case X drops the role.
    return document.querySelector('form[role="search"], form[aria-label="Search"]');
  }
};

// Self-guard by hostname so the LinkedIn / YouTube adapter scripts injected
// alongside this one on iOS don't claim window.BouncerAdapter on x.com.
// Regex mirrors src/shared/platforms.ts PLATFORM_RUNTIME.twitter.hostPattern.
if (/(^|\.)(x|twitter)\.com$/i.test(location.hostname)) {
  window.BouncerAdapter = BouncerTwitterAdapter;
}
