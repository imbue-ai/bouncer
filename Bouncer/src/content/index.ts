// Bouncer - Content Script
// Entry point: post processing, observers, init, storage/message listeners

import type { PlatformAdapter, PostContent, PipelineResponse, BackgroundToContentMessage, DescriptionKey, AiFilterIntentState } from '../types';
import { getStorage, removeStorage, getDescriptions, setDescriptions, phraseSetKey, filteringPausedKeyFor, isPausedValue, getFilteringPaused, getExcludedAccounts, exclusionIdentity, excludedAccountsKeyFor } from '../shared/storage';
import { enabledStorageKey } from '../shared/platforms';
import { hexToRgbChannels, hexToDarkRgbChannels, contrastTextColor } from '../shared/brand-color';
import { FILTER_PACK_CODE_PREFIX } from '../shared/share-encoding';

import {
  IS_IOS, initIOS,
  getFFPageActive, getIOSPageContainer, getFFFabButton,
  renderIOSCategories, updateIOSFilteredCount,
  handleDOMMutationIOS,
} from './ios';

import {
  initUI, checkAuthStatus,
  getFilteredPosts, getFilteredTabActive,
  updateTheme,
  injectFilterPhrasesInput, injectBottomFilterBox, injectMobileFilterBox,
  injectBannerFilterBox,
  syncFilterPhrases, addFilterPhrase, removeFilterPhrase, clearFilteredPosts,
  restoreOrRefreshFilteredPosts, restoreFilteredRepliesOnPage, restoreFilteredPostsByAccounts,
  showSettingsModal, renderFilteredPostsView,
  initModelLoadingListener,
  markPostPending, markPostVerified, getVerificationBar,
  storeFilteredPost, hidePost, showApiKeyWarning,
  addContextMenuHandler,
  addWhyAnnoyingButton,
  processImportCodeInPost,
  handleDOMMutation,
  currentPauseScope,
  setupSearchBarHide,
  initDetectorStates,
  updateDetectorState,
  isGuestLimitReached,
  refreshAiIndicatorUI,
  setKeepOnlyMode,
  maybeShowPlatformOnboarding,
  maybeShowExperimentPrompt,
  noteTweetSeenForWelcomeTip,
  noteTweetSeenForExperimentPrompt,
  removeWelcomeTip,
} from './ui';

import { formatPostForEvaluation, phraseAddNeedsReEvaluation, isXWebApp } from '../shared/utils';
import { initBlueskySeeMore, mountSeeMoreRow, noteTimelinePost, INJECTED_POST_SELECTOR } from './bluesky-see-more';
import { initFeedCheckin, noteCheckinPost } from './feed-checkin';
import { initLikedPosts } from './liked-posts';
import {
  findStructuralMatch,
  structuralFilterKind,
  STRUCTURAL_FILTER_SITES,
  STRUCTURAL_KIND_LABELS,
  type StructuralKind,
} from '../shared/structural-filters';

(function() {
  'use strict';

  // Safari re-injects content scripts when extension permissions change on
  // an already-loaded tab. Each re-injection has a fresh module scope and
  // would register duplicate listeners + create duplicate UI. Guard with a
  // window-level sentinel so only the first injection per page runs.
  interface BouncerWindow extends Window { __bouncerContentScriptLoaded?: boolean }
  const w = window as unknown as BouncerWindow;
  if (w.__bouncerContentScriptLoaded) {
    console.log('[Bouncer] Content script already loaded in this tab — skipping re-init');
    return;
  }
  w.__bouncerContentScriptLoaded = true;

  // Platform adapter (loaded by manifest before content.js)
  if (typeof BouncerAdapter === 'undefined') {
    console.error('[Bouncer] No platform adapter found');
    return;
  }
  console.log('[Bouncer] Content script starting, IS_IOS:', IS_IOS);
  const adapter: PlatformAdapter = new BouncerAdapter();
  console.log('[Bouncer] Adapter loaded:', adapter.siteId);
  document.body.classList.add(`site-${adapter.siteId}`);

  if (IS_IOS) document.body.classList.add('ff-ios');

  // Site-specific storage key for filter phrases
  const descriptionsKey: DescriptionKey = `descriptions_${adapter.siteId}`;

  // Custom accent color (popup "Accent Color" picker). Overriding
  // --bouncer-brand-rgb inline on <html> outranks content.css's :root rule;
  // clearing the inline value falls back to the default orange. Runs
  // regardless of the platform toggle — it only recolors Bouncer's own UI.
  function applyBrandColor(hex: unknown): void {
    const channels = typeof hex === 'string' ? hexToRgbChannels(hex) : null;
    // Light mode renders several accents in a darkened companion shade
    // (--bouncer-brand-dark-rgb) — derive it from the same pick so both
    // themes retheme together.
    const darkChannels = typeof hex === 'string' ? hexToDarkRgbChannels(hex) : null;
    if (channels && darkChannels) {
      document.documentElement.style.setProperty('--bouncer-brand-rgb', channels);
      document.documentElement.style.setProperty('--bouncer-brand-dark-rgb', darkChannels);
      // Badge/button text on the accent: black when the accent is too light
      // for white text to read.
      document.documentElement.style.setProperty('--bouncer-brand-contrast', contrastTextColor(hex as string));
    } else {
      document.documentElement.style.removeProperty('--bouncer-brand-rgb');
      document.documentElement.style.removeProperty('--bouncer-brand-dark-rgb');
      document.documentElement.style.removeProperty('--bouncer-brand-contrast');
    }
  }
  // "Colored border on input box" popup toggle. Only `false` opts out —
  // absent keeps the brand-accent outline. New installs are seeded to false
  // at install time (see background/index.ts), so absence in practice means
  // a pre-seed install or an explicit opt-in. The class makes content.css
  // restyle the filter box to the platform's native card border.
  function applyColoredBorder(value: unknown): void {
    document.documentElement.classList.toggle('bouncer-plain-border', value === false);
  }
  getStorage(['brandColor', 'coloredBorder'])
    .then(data => {
      applyBrandColor(data.brandColor);
      applyColoredBorder(data.coloredBorder);
    })
    .catch(err => console.error('[Bouncer] Failed to load accent color:', err));
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes.brandColor) {
      applyBrandColor(changes.brandColor.newValue);
    }
    if (changes.coloredBorder) {
      applyColoredBorder(changes.coloredBorder.newValue);
    }
  });

  // One-time migration: move descriptions from sync to local storage
  (async () => {
    const localArr = await getDescriptions(descriptionsKey);
    if (localArr.length) return; // already migrated
    const syncArr = await getDescriptions(descriptionsKey);
    if (syncArr.length) {
      await setDescriptions(descriptionsKey, syncArr);
      await removeStorage(descriptionsKey);
    }
  })().catch(err => console.error('[Bouncer] Migration failed:', err));


  // ==================== Core State ====================

  const processedPosts = new WeakSet<HTMLElement>();
  const postReasonings = new WeakMap<HTMLElement, { shouldHide: boolean; reasoning: string; rawResponse?: string | null; isApiError?: boolean }>();
  const errorPostUrls = new Set<string>();
  const lastProcessedContent = new WeakMap<HTMLElement, string>();
  const pendingPostReeval = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  const POST_REEVAL_DELAY = 50;

  const pendingPosts = new Set<HTMLElement>();
  const stuckPostCheckDelay = 5000;
  let isLocalModelActive = false;
  let enabled = true;
  // Cached `filterReplies` setting; loaded on init and kept current by the
  // storage-change listener below. Defaults to true so the gate is a no-op
  // until the user explicitly opts out.
  let filterReplies = true;
  // LinkedIn "keep only" mode (browser only — the iOS app never offers it).
  // The pipeline runs completely unchanged; the verdict is negated at the
  // last moment (see effectiveShouldHide in evaluatePost) so matching posts
  // are the ones that stay. Cached like filterReplies: loaded on init, kept
  // current by the storage-change listener.
  const keepOnlyAvailable = adapter.siteId === 'linkedin' && !IS_IOS;
  let keepOnlyMode = false;
  // Gates the negation: with zero filter phrases every verdict is a skip
  // (shouldHide=false), and negating those would hide the entire feed.
  let sitePhraseCount = 0;
  let currentlyProcessingPostUrl: string | null = null;

  // ==================== Wire up modules ====================

  initUI({
    beforeSignInRefresh: () => decideSeeMore('sign-in'),
    adapter,
    descriptionsKey,
    IS_IOS,
    // iOS state/functions
    getIOSPageContainer,
    getFFFabButton,
    updateIOSFilteredCount,
    renderIOSCategories,
    // Index functions
    findPosts: () => findPosts(),
    extractPostContent: (article: HTMLElement) => extractPostContent(article),
    reEvaluateAllPosts: () => reEvaluateAllPosts(),
    processExistingPosts: () => processExistingPosts(),
    evaluatePost: (article: HTMLElement) => evaluatePost(article),
    reEvaluateSinglePost: (article: HTMLElement) => reEvaluateSinglePost(article),
    // Shared state (refs)
    processedPosts,
    postReasonings,
    pendingPosts,
  });

  // See more (injected posts, in-feed cards, the liked-post signal and the
  // Bouncer box's topic row) is built on the legacy X app's DOM, so it stays
  // off on x-web. Whether this user gets it is the server's call
  // (isSeeMoreEnabled in the background), asked once at page load and once
  // on sign-in; the Bouncer box waits for the answer (init below, and
  // beforeSignInRefresh in ui.ts), so it is drawn once, with or without it.
  // Turning off mid-session applies on the next load.
  const SEE_MORE_ANSWER_WAIT_MS = 4000;
  let seeMoreActive = false;

  // The one way See more turns on: every part of it, including UI built
  // before it was on.
  function activateSeeMore(): void {
    if (seeMoreActive) return;
    seeMoreActive = true;
    initBlueskySeeMore(adapter, { processPost: article => processPost(article) });
    initFeedCheckin(adapter);
    initLikedPosts(adapter);
    document.querySelectorAll<HTMLElement>('.bsky-see-more-row').forEach(row => {
      if (!row.hasChildNodes()) mountSeeMoreRow(row);
    });
    for (const article of findPosts()) {
      noteTimelinePost(article);
      noteCheckinPost(article);
    }
  }

  async function decideSeeMore(trigger: string): Promise<void> {
    if (seeMoreActive || adapter.siteId !== 'twitter' || isXWebApp()) return;
    // The wait only bounds how long the Bouncer box is held: a "yes" that
    // lands after it (e.g. Firefox waking its idle background page, auth and
    // the socket included) still turns See more on, UI already built included.
    const answer = (chrome.runtime.sendMessage({ type: 'getSeeMoreEnabled' }) as Promise<{ enabled?: boolean } | undefined>)
      .then(reply => {
        if (reply?.enabled !== true) return;
        console.log(`[Bouncer] See more: starting (${trigger})`);
        activateSeeMore();
      });
    await Promise.race([
      answer,
      new Promise<void>(resolve => setTimeout(resolve, SEE_MORE_ANSWER_WAIT_MS)),
    ]);
  }

  initIOS({
    adapter,
    descriptionsKey,
    // UI functions
    showSettingsModal,
    renderFilteredPostsView,
    updateTheme,
    addFilterPhrase,
    removeFilterPhrase,
    getFilteredPosts,
  });

  // ==================== Core Functions ====================

  // Includes "See more" posts placed in the timeline, which go through the
  // same pipeline as tweets (bluesky-see-more.ts).
  function findPosts(): HTMLElement[] {
    const selector = adapter.siteId === 'twitter' ? `${adapter.selectors.post}, ${INJECTED_POST_SELECTOR}` : adapter.selectors.post;
    return Array.from(document.querySelectorAll<HTMLElement>(selector));
  }

  // Tab-dispatch messages from background reference an evaluation by a UUID
  // we generated when sending the evaluatePost message. This map gives us the
  // article back regardless of postUrl (some posts have no time link / no
  // store URL). Entries auto-expire 30s after the evaluation completes so
  // late-arriving detector responses (e.g. AI taking 14s post-race) still
  // route correctly.
  const articleByEvaluationId = new Map<string, HTMLElement>();
  const EVALUATION_ID_TTL_MS = 30000;

  function registerEvaluation(id: string, article: HTMLElement) {
    articleByEvaluationId.set(id, article);
  }
  function releaseEvaluation(id: string) {
    setTimeout(() => articleByEvaluationId.delete(id), EVALUATION_ID_TTL_MS);
  }
  function articleForEvaluation(id: string | undefined): HTMLElement | null {
    if (!id) return null;
    return articleByEvaluationId.get(id) ?? null;
  }

  function extractPostContent(article: HTMLElement): PostContent {
    return adapter.extractPostContent(article);
  }

  async function checkLocalModelActive() {
    try {
      const data = await getStorage(['selectedModel']);
      const model = data.selectedModel || 'imbue';
      isLocalModelActive = model.startsWith('local:');
    } catch (err) {
      console.debug('[Bouncer] Failed to check model type:', err);
      isLocalModelActive = false;
    }
  }

  // Mirror evaluatePost's extraction strategy so a cache key we clear
  // matches the one that was written. In in-app mode (Android/iOS WKWebView)
  // evaluatePost falls back to DOM when the Redux store isn't reachable;
  // if we don't mirror that fallback here, the cache delete misses (store
  // text ≠ DOM text → different cache keys) or the caller returns silently
  // and the Re-evaluate button does nothing.
  async function extractForReEvaluation(article: HTMLElement): Promise<PostContent | undefined> {
    let content: PostContent | undefined;
    try {
      content = await adapter.extractPostContentFromStore(article) ?? undefined;
    } catch { /* store not ready */ }
    if (!content && isInApp) {
      content = extractPostContent(article);
    }
    return content;
  }

  // Re-evaluate a single post
  async function reEvaluateSinglePost(article: HTMLElement) {
    const content = await extractForReEvaluation(article);
    if (!content) return;

    const hasContent = content.text.trim() || (content.imageUrls && content.imageUrls.length > 0);
    if (!hasContent) return;

    await chrome.runtime.sendMessage({
      type: 'clearSinglePost',
      post: formatPostForEvaluation(content),
      imageUrls: content.imageUrls || [],
      postUrl: content.postUrl || null,
      siteId: adapter.siteId
    });

    postReasonings.delete(article);
    await evaluatePost(article);
  }

  // Accounts were removed from the excluded list: classify the visible posts
  // by those authors, which evaluatePost had been skipping. Only their posts
  // can change, so this is a targeted version of reEvaluateAllPosts' sweep
  // (same skips, same deferred pending UI). Cached verdicts are reused —
  // posts classified before the exclusion re-hide without a model call.
  async function reEvaluatePostsByAccounts(identities: Set<string>) {
    const skipReplies = !filterReplies && adapter.isPermalinkView();
    for (const article of findPosts()) {
      if (adapter.getPostContainer(article).dataset.filteredByExtension) continue;
      if (adapter.isMainPost(article)) continue;
      if (skipReplies) continue;

      const content = await extractForReEvaluation(article);
      if (!content) continue;
      const identity = exclusionIdentity(adapter.siteId, content);
      if (!identity || !identities.has(identity)) continue;

      processedPosts.delete(article);
      postReasonings.delete(article);
      const pendingTimer = setTimeout(() => markPostPending(article), 120);
      evaluatePost(article)
        .catch(err => console.error('[Bouncer] evaluatePost failed:', err))
        .finally(() => clearTimeout(pendingTimer));
    }
  }

  const MAX_STORE_RETRIES = 3;

  // In-app WKWebView mode. The store extractors are injected into the page
  // world natively (see FilteredWebView.swift), so the same store-based
  // extraction desktop uses works here too. We prefer the store and fall back
  // to DOM only for surfaces the extractor doesn't cover (e.g. mobile YouTube
  // watch cards), rather than the desktop retry-via-observer dance.
  const isInApp = typeof chrome !== 'undefined' && chrome._polyfilled;

  // Evaluate a post using the background script. With structuralOnly, only
  // the deterministic structural filters run: a matching post hides, a
  // non-matching post keeps its existing verdict untouched (no model call,
  // no pending UI) — used when a phrase-add changed nothing the model sees.
  async function evaluatePost(article: HTMLElement, structuralOnly = false) {
    console.log('[Bouncer] evaluatePost called, isInApp:', isInApp);
    // Guest trial exhausted — stop filtering until the user signs in.
    if (isGuestLimitReached()) return;

    // A paused scope sends nothing to any backend: no classification, no AI
    // detection, and no feed-capture telemetry (which would otherwise fire
    // precisely because pause masks the phrase list to empty). Unpausing
    // re-evaluates visible posts via the storage listener's
    // reEvaluateAllPosts call.
    try {
      if (await getFilteringPaused(adapter.siteId, currentPauseScope())) {
        postReasonings.set(article, {
          shouldHide: false,
          reasoning: 'Filtering is paused on this page.'
        });
        markPostVerified(article);
        return;
      }
    } catch { /* storage unavailable — fall through to normal evaluation */ }

    let content: PostContent | undefined;

    if (isInApp) {
      // Prefer store extraction (same path as desktop); fall back to DOM for
      // surfaces the page-world extractor doesn't cover (e.g. mobile watch).
      try {
        content = await adapter.extractPostContentFromStore(article) ?? undefined;
      } catch { /* extractor not ready */ }
      if (!content) content = extractPostContent(article);
      console.log('[Bouncer] extraction (fromStore=' + (content?.fromStore === true) + '):', content?.text?.substring(0, 80));
    } else {
      // Extension: extract post content from platform store (preferred source)
      try {
        content = await adapter.extractPostContentFromStore(article) ?? undefined;
      } catch { /* store not ready */ }

      // If store returned nothing, defer for MutationObserver to retry
      if (!content) {
        const retries = parseInt(article.dataset.ffStoreRetries || '0', 10);
        if (retries >= MAX_STORE_RETRIES) {
          console.warn('[Bouncer] Store extraction failed after', MAX_STORE_RETRIES, 'retries, skipping post');
          postReasonings.set(article, {
            shouldHide: false,
            reasoning: 'Could not extract post data from store.'
          });
          markPostVerified(article);
          return;
        }
        article.dataset.ffStoreRetries = String(retries + 1);
        processedPosts.delete(article);
        return;
      }
    }

    // Clear retry counter on success
    delete article.dataset.ffStoreRetries;

    const hasText = content.text.trim().length > 0;
    const hasImages = content.imageUrls && content.imageUrls.length > 0;

    if (!hasText && !hasImages) {
      postReasonings.set(article, {
        shouldHide: false,
        reasoning: 'No text or images to evaluate.'
      });
      markPostVerified(article);
      return;
    }

    // Posts from accounts the user excluded skip classification entirely —
    // no model call, and in cloud mode the post never leaves the browser.
    try {
      const excluded = await getExcludedAccounts(adapter.siteId);
      if (excluded.length > 0) {
        const identity = exclusionIdentity(adapter.siteId, content);
        if (identity && excluded.includes(identity)) {
          postReasonings.set(article, {
            shouldHide: false,
            reasoning: 'Author is in your excluded accounts list.'
          });
          markPostVerified(article);
          return;
        }
      }
    } catch { /* storage unavailable — fall through to normal evaluation */ }

    // Structural filter phrases ("no retweets", "quote tweets", "videos")
    // resolve deterministically from adapter-extracted post attributes — no
    // model call, zero false positives. getSettings() mirrors this by
    // excluding them from the category list the model sees.
    // Like the model path, they're suspended while this page's scope is paused.
    const pauseScope = currentPauseScope();
    let structuralMatch: { phrase: string; kind: StructuralKind } | null = null;
    if (STRUCTURAL_FILTER_SITES.has(adapter.siteId)) {
      try {
        if (!await getFilteringPaused(adapter.siteId, pauseScope)) {
          structuralMatch = findStructuralMatch(await getDescriptions(descriptionsKey), content);
        }
      } catch { /* storage unavailable — fall through to the model */ }
    }
    if (structuralOnly && !structuralMatch) return;

    const evaluationId = crypto.randomUUID();
    registerEvaluation(evaluationId, article);
    try {
      let response: PipelineResponse;
      if (structuralMatch) {
        response = {
          shouldHide: true,
          reasoning: `This post is ${STRUCTURAL_KIND_LABELS[structuralMatch.kind]}, matching your "${structuralMatch.phrase}" filter (detected from the post's structure, not by AI).`,
          category: structuralMatch.phrase,
          // Deterministic verdicts hide instantly, like cache hits — the
          // verdict was knowable before the post rendered.
          cached: true,
        };
      } else {
        response = await chrome.runtime.sendMessage({
          type: 'evaluatePost',
          evaluationId,
          post: formatPostForEvaluation(content),
          rawText: content.text,
          imageUrls: content.imageUrls || [],
          quotedImageUrls: content.quotedImageUrls,
          postUrl: content.postUrl || null,
          siteId: adapter.siteId,
          pauseScope,
          // On a permalink page everything below the main post is a
          // reply/comment — the pipeline applies the reply-specific
          // AI-text threshold to these.
          isReply: adapter.isPermalinkView()
        });
      }
      releaseEvaluation(evaluationId);

      // Clear processing tracker when this post's evaluation completes
      if (content.postUrl && content.postUrl === currentlyProcessingPostUrl) {
        currentlyProcessingPostUrl = null;
      }

      if (response == null) {
        // Skip - post stays as-is (pending). Covers: disabled, no_rules,
        // page_reload, and Safari's MV3 quirk of resolving sendMessage with
        // `undefined` when the service worker tears the channel down before
        // sendResponse is called (Chrome/Firefox keep the promise pending).
        // Treat both as "leave the post alone" rather than letting the
        // `'retry' in response` check below throw on a non-object.
        return;
      }

      if ('retry' in response) {
        // Retry cases (model_not_downloaded, settings_changed) - remove from processed so post retries
        processedPosts.delete(article);
        return;
      }

      if ('error' in response) {
        if (response.error === 'no_api_key') {
          showApiKeyWarning();
          postReasonings.set(article, {
            shouldHide: false,
            reasoning: 'No API key configured.'
          });
          markPostVerified(article);
          return;
        }
        // PipelineError - track for retry via error broadcasts
        postReasonings.set(article, { shouldHide: false, isApiError: true, reasoning: response.reasoning });
        if (content.postUrl) errorPostUrls.add(content.postUrl);
        article.dataset.errorType = response.error;
        const verificationBar = getVerificationBar(article);
        verificationBar.classList.remove('pending', 'verified', 'api-error');
        // Rate-limit errors fall back to the pending state; all other API errors
        // leave the bar invisible. The red .api-error stripe has been removed
        // entirely — a red stripe on a tweet is always wrong.
        if (response.error === 'rate_limit') verificationBar.classList.add('pending');
        article.removeAttribute('data-ff-pending');
        return;
      }

      // EvaluationResult. Tweets that share a Bouncer filter pack are exempt
      // from auto-hiding — otherwise the import button would get filtered
      // before the recipient could click it. The substring check is robust:
      // bncr2_ is the share-code prefix and is unique enough that false
      // positives are effectively zero. Manual user-flagged hides (in ui.ts)
      // remain unaffected — this only vetoes the AI's automatic decision.
      const containsShareCode = (article.textContent || '').includes(FILTER_PACK_CODE_PREFIX);
      // "Keep only" mode (LinkedIn browser only): identical pipeline, verdict
      // negated at the last moment — matching posts stay, everything else is
      // hidden. Only engages with at least one phrase set (a phraseless feed
      // yields all-skip verdicts, whose negation would blank the feed), and
      // the share-code veto still wins so import buttons survive.
      const verdictHides = (keepOnlyMode && sitePhraseCount > 0)
        ? !response.shouldHide
        : response.shouldHide;
      const effectiveShouldHide = verdictHides && !containsShareCode;

      postReasonings.set(article, {
        shouldHide: effectiveShouldHide,
        reasoning: response.reasoning || 'No reasoning available',
        rawResponse: response.rawResponse || null
      });

      if (effectiveShouldHide) {
        if (content.postUrl) {
          errorPostUrls.delete(content.postUrl);
        }

        // Re-extract fresh DOM data for display HTML (links, emojis, formatting)
        const freshContent = extractPostContent(article);
        const mergedContent: PostContent = {
          ...content,
          // Images: always use store data (complete from the start)
          imageUrls: content.imageUrls?.length > 0 ? content.imageUrls : freshContent.imageUrls,
          // Display HTML: always prefer DOM (has rich formatting)
          textHtml: freshContent.textHtml || content.textHtml,
          quote: freshContent.quote || content.quote,
          // Best of both for metadata
          postUrl: content.postUrl || freshContent.postUrl,
          avatarUrl: freshContent.avatarUrl || content.avatarUrl,
        };

        // Store in filtered posts list
        storeFilteredPost(article, mergedContent, response.reasoning, response.rawResponse || '', response.category || null, response.matches ?? null);

        const bar = article.querySelector('.post-verification-bar');
        const wasVerified = bar && bar.classList.contains('verified');

        // Skip the fade-out animation for posts above the viewport —
        // they'll be hidden later by the observer when they scroll into view
        const container = adapter.getPostContainer(article);
        const isAboveViewport = container && container.getBoundingClientRect().bottom <= 0;

        if (isAboveViewport) {
          hidePost(article);
        } else if (wasVerified) {
          article.style.transition = 'opacity 0.3s ease';
          article.style.opacity = '0';
          setTimeout(() => hidePost(article), 300);
        } else if (response.cached) {
          // Instant hide for cache hits (post was already evaluated in a prior scroll)
          hidePost(article);
        } else {
          // Animated fade-out for fresh evaluations
          article.style.transition = 'opacity 0.3s ease';
          article.style.opacity = '0';
          setTimeout(() => hidePost(article), 300);
        }
      } else {
        if (content.postUrl) {
          errorPostUrls.delete(content.postUrl);
        }
        markPostVerified(article);
      }
    } catch (err) {
      console.debug('Post evaluation error:', err);
      releaseEvaluation(evaluationId);
      postReasonings.set(article, {
        shouldHide: false,
        reasoning: `Error evaluating: ${(err instanceof Error) ? err.message : 'Unknown error'}`
      });
      markPostVerified(article);
    }
  }

  // Process a single post - sends it to background for evaluation
  function processPost(article: HTMLElement, forceForYou = false) {
    if (getFFPageActive()) { console.log('[Bouncer] processPost: skipped (FF page active)'); return; }
    if (!forceForYou && !adapter.shouldProcessCurrentPage()) { console.log('[Bouncer] processPost: skipped (shouldProcessCurrentPage false, path:', window.location.pathname, ')'); return; }

    if (adapter.isMainPost(article)) return;

    // "Filter replies/comments" toggle: on a permalink page everything
    // below the main post is a reply. The main-timeline filter is
    // unaffected because adapter.isPermalinkView() is false there.
    if (!filterReplies && adapter.isPermalinkView()) {
      // Replies hidden while the toggle was on can resurface via the SPA's
      // cached conversation DOM, still carrying our display:none. The
      // flip-time sweep in the storage listener only fixes the page the
      // user was viewing at that moment — restore stragglers here as they
      // reappear.
      const cell = adapter.getPostContainer(article);
      if (cell.dataset.filteredByExtension) {
        cell.style.display = '';
        delete cell.dataset.filteredByExtension;
        processedPosts.delete(article);
      }
      return;
    }

    if (processedPosts.has(article)) return;
    if (article.dataset.filteredByExtension) return;

    if (article.closest('.filtered-view-container') || article.closest('.ff-ios-page')) return;

    processedPosts.add(article);

    // Track post identity via URL (lightweight - avoids full DOM extraction)
    const contentKey = adapter.getPostContentKey(article);
    lastProcessedContent.set(article, contentKey);
    noteTweetSeenForWelcomeTip().catch(err => console.error('[Bouncer] welcome tip count failed:', err));
    noteTweetSeenForExperimentPrompt().catch(err => console.error('[Bouncer] experiment prompt count failed:', err));

    addContextMenuHandler(article);

    // Add inline "why annoying" trash-can button next to Share
    addWhyAnnoyingButton(article);

    // "See more …": maybe slot a Bluesky post into this tweet's cell
    noteTimelinePost(article);

    // Every so often, a card offering filters for the posts around it,
    // or a "See more" topic field
    noteCheckinPost(article);

    if (forceForYou || adapter.shouldProcessCurrentPage()) {
      evaluatePost(article).catch(err => console.error('[Bouncer] evaluatePost failed:', err));
    }
  }

  function processExistingPosts(forceForYou = false) {
    const posts = findPosts();
    posts.forEach(article => processPost(article, forceForYou));
  }

  // A phrase add wipes the verdict cache, and X can hold 150+ posts in the
  // DOM (plus injected See-more posts) — re-sending all of them at once blew
  // through the backend's per-user tweetFilter rate limit (200/min). Only
  // posts within a couple of screens are re-evaluated immediately; the rest
  // keep their old verdict until they scroll near (flushDeferredReEvaluations).
  const REEVAL_NEAR_SCREENS = 2;
  const deferredReEvaluations = new Set<HTMLElement>();

  function isNearViewport(article: HTMLElement): boolean {
    const rect = article.getBoundingClientRect();
    if (rect.height === 0) return false; // detached or display:none
    const vh = window.innerHeight;
    return rect.bottom > -vh * REEVAL_NEAR_SCREENS && rect.top < vh * (REEVAL_NEAR_SCREENS + 1);
  }

  function reEvaluatePost(article: HTMLElement) {
    processedPosts.delete(article);

    // Defer the pending indicator — cache hits resolve quickly and we don't
    // want posts to flash the dim/bar state when the evaluation comes back
    // before the timer fires. If the evaluation resolves before the timer
    // fires, the post never goes through the pending UI; true cache misses
    // still show pending after the short delay.
    const pendingTimer = setTimeout(() => markPostPending(article), 120);
    evaluatePost(article)
      .catch(err => console.error('[Bouncer] evaluatePost failed:', err))
      .finally(() => clearTimeout(pendingTimer));
  }

  function flushDeferredReEvaluations() {
    for (const article of deferredReEvaluations) {
      if (!article.isConnected) {
        deferredReEvaluations.delete(article);
        continue;
      }
      if (adapter.getPostContainer(article).dataset.filteredByExtension) {
        deferredReEvaluations.delete(article);
        continue;
      }
      if (!isNearViewport(article)) continue;
      deferredReEvaluations.delete(article);
      reEvaluatePost(article);
    }
  }

  let deferredFlushTimer: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener('scroll', () => {
    if (deferredReEvaluations.size === 0 || deferredFlushTimer) return;
    deferredFlushTimer = setTimeout(() => {
      deferredFlushTimer = null;
      flushDeferredReEvaluations();
    }, 250);
  }, { passive: true });

  function reEvaluateAllPosts() {
    const posts = findPosts();
    const skipReplies = !filterReplies && adapter.isPermalinkView();
    posts.forEach(article => {
      if (adapter.getPostContainer(article).dataset.filteredByExtension) {
        return;
      }
      if (adapter.isMainPost(article)) return;
      if (skipReplies) return;

      if (!isNearViewport(article)) {
        deferredReEvaluations.add(article);
        return;
      }
      deferredReEvaluations.delete(article);
      reEvaluatePost(article);
    });
  }

  // Apply only the deterministic structural filters to the visible feed —
  // no model calls, no pending UI. Used when a phrase-add consists solely of
  // structural phrases: the model's category set didn't change (the backend
  // keeps its verdict cache for the same reason), so a full re-evaluation
  // sweep would grey out the feed for nothing.
  function applyStructuralFilters() {
    const posts = findPosts();
    const skipReplies = !filterReplies && adapter.isPermalinkView();
    posts.forEach(article => {
      if (adapter.getPostContainer(article).dataset.filteredByExtension) return;
      if (adapter.isMainPost(article)) return;
      if (skipReplies) return;
      evaluatePost(article, true)
        .catch(err => console.error('[Bouncer] structural filter sweep failed:', err));
    });
  }

  // ==================== Post Re-evaluation ====================

  function schedulePostReeval(article: HTMLElement) {
    if (!article.isConnected) return;
    if (adapter.isMainPost(article)) return;
    if (!filterReplies && adapter.isPermalinkView()) return;
    if (adapter.getPostContainer(article).dataset.filteredByExtension) return;

    if (pendingPostReeval.has(article)) {
      clearTimeout(pendingPostReeval.get(article));
    }

    const timeoutId = setTimeout(() => {
      pendingPostReeval.delete(article);

      if (!article.isConnected) return;

      // Lightweight content key to detect DOM recycling
      const contentKey = adapter.getPostContentKey(article);

      const previousKey = lastProcessedContent.get(article);
      if (previousKey === contentKey) {
        return;
      }

      processedPosts.delete(article);
      postReasonings.delete(article);
      const oldBar = article.querySelector('.post-verification-bar');
      if (oldBar) oldBar.remove();

      lastProcessedContent.set(article, contentKey);

      processPost(article, true);
    }, POST_REEVAL_DELAY);

    pendingPostReeval.set(article, timeoutId);
  }

  // ==================== Import-Code Observer ====================

  // The "import filter pack" transform is a pure DOM enhancement — it doesn't
  // classify or filter anything. Run it on every visible tweet regardless of
  // adapter.shouldProcessCurrentPage(), so profile pages, the explore feed,
  // search, and individual tweet permalinks all get the button swap too.
  function observeImportCodes() {
    const scan = (root: ParentNode) => {
      root.querySelectorAll<HTMLElement>(adapter.selectors.post).forEach(processImportCodeInPost);
    };
    scan(document);
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          const el = node as HTMLElement;
          if (!el.querySelectorAll) continue;
          if (el.matches?.(adapter.selectors.post)) processImportCodeInPost(el);
          scan(el);
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ==================== Observer ====================

  function observePosts() {
    const existingPosts = findPosts();
    console.log('[Bouncer] observePosts: found', existingPosts.length, 'existing posts, shouldProcess:', adapter.shouldProcessCurrentPage());
    existingPosts.forEach(article => processPost(article));

    const observer = new MutationObserver((mutations) => {
      if (!enabled) return;
      if (!adapter.shouldProcessCurrentPage()) return;
      if (getFilteredTabActive() || getFFPageActive()) return;

      for (const mutation of mutations) {
        // SPA back-nav case: YT re-renders the inner subtree of an existing
        // post (e.g. swaps the metadata host) WITHOUT re-adding the
        // `yt-lockup-view-model` wrapper, so `selectors.mutations` below
        // misses it. Walk up from the mutation target to find the
        // containing post and re-attach the trash button if it's been
        // wiped. The button-add call is idempotent, so this is a no-op
        // when nothing was lost.
        if (mutation.target instanceof Element && mutation.addedNodes.length > 0) {
          const containerPost = mutation.target.closest<HTMLElement>(adapter.selectors.post);
          if (containerPost && !containerPost.querySelector('.ff-why-annoying-btn')) {
            addWhyAnnoyingButton(containerPost);
          }
        }

        for (const node of mutation.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          const el = node as HTMLElement;
          if (!el.querySelectorAll) continue;

          if (el.matches?.(adapter.selectors.post)) {
            processPost(el);
          }

          el.querySelectorAll<HTMLElement>(adapter.selectors.post).forEach(article => processPost(article));

          // Watch for text mutations (DOM recycling detection)
          el.querySelectorAll(adapter.selectors.mutations)
            .forEach(mutEl => {
              const article = mutEl.closest<HTMLElement>(adapter.selectors.post);
              if (article) {
                schedulePostReeval(article);
                // Re-hydration may have wiped out our trash button (its anchor
                // is a child of the freshly rendered lockup). Re-inject — the
                // call is idempotent, so it's a no-op when the button survives.
                addWhyAnnoyingButton(article);
              }
            });
        }
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true
    });
  }

  // ==================== Init ====================

  async function init() {
    // Per-platform master switch. `adapter.siteId` is the source of truth
    // for which storage key gates this run. Default true so installs that
    // pre-date the toggle keep filtering as before. The {id}Enabled naming
    // convention is centralized in the platform registry.
    const platformKey = enabledStorageKey(adapter.siteId);
    const data = await getStorage(['enabled', 'filterReplies', 'linkedinKeepOnly', platformKey]);
    let globalEnabled = data.enabled !== false;
    const platformEnabled = data[platformKey] !== false;
    enabled = globalEnabled && platformEnabled;
    // Treat undefined as true so users on builds released before this
    // setting existed keep their current behavior.
    filterReplies = data.filterReplies !== false;
    keepOnlyMode = keepOnlyAvailable && data.linkedinKeepOnly === true;
    setKeepOnlyMode(keepOnlyMode);
    sitePhraseCount = (await getDescriptions(descriptionsKey)).length;

    // Platform is off — don't inject any UI, don't observe posts, don't
    // wire up any listeners beyond the one that watches for re-enable.
    // The adapter constructor may have already injected platform-specific
    // chrome (e.g. YT's mini-guide entry); strip it now and let CSS
    // (`body.bouncer-disabled`) suppress anything its observers re-add.
    if (!platformEnabled) {
      document.body.classList.add('bouncer-disabled');
      document.querySelectorAll('.bouncer-mini-guide-entry, .bouncer-title-logo').forEach(el => el.remove());
      // A full reload is the cleanest way to bring all Bouncer UI back
      // when the user flips the toggle on — re-threading observers and
      // injectors mid-page isn't worth the maintenance burden.
      chrome.storage.onChanged.addListener((changes) => {
        if (changes[platformKey] && changes[platformKey].newValue !== false) {
          location.reload();
        }
      });
      return;
    }

    await checkLocalModelActive();
    // First-install "activate other platforms?" popup. Fired before (and not
    // awaited by) the auth check so it appears ahead of — and independent
    // of — any sign-in gating.
    const platformOnboarding = maybeShowPlatformOnboarding()
      .catch(err => console.error('[Bouncer] Platform onboarding popup failed:', err));
    await checkAuthStatus();
    // Signed-in users get the experiment opt-in prompt on x.com once auth is
    // known (new installs only after their first 300 viewed posts).
    void platformOnboarding
      .then(() => maybeShowExperimentPrompt('pageLoad'))
      .catch(err => console.error('[Bouncer] Experiment prompt failed:', err));

    if (enabled) {
      observePosts();
      processExistingPosts();
    }

    // Filtering is already running; the Bouncer box waits for See more's
    // answer so it isn't redrawn a moment later.
    await decideSeeMore('page load').catch(err => console.error('[Bouncer] See more check failed:', err));


    // Always run the import-code transform, even on pages where filter
    // classification is gated off (profiles, notifications, lists, etc.) —
    // users should be able to import shared filter packs from anywhere.
    observeImportCodes();

    if (adapter.filterBoxPlacement === 'banner') {
      injectBannerFilterBox();
    } else {
      injectFilterPhrasesInput();
      injectBottomFilterBox();
      injectMobileFilterBox();
    }

    initModelLoadingListener();

    // Observe for sidebar appearing later or being replaced during SPA navigation
    const uiObserver = new MutationObserver(() => {
      handleDOMMutation();
      handleDOMMutationIOS();
    });
    uiObserver.observe(document.body, { childList: true, subtree: true });

    // Hide bouncer sidebar when Twitter's search bar is focused
    setupSearchBarHide();

    // Observe for theme changes (platform changes body background color)
    const themeObserver = new MutationObserver(() => {
      updateTheme();
    });
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
    // Sites that rewrite <html>'s class list drop our theme class with it.
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    // Apply once now: the filter-box injectors also call it, but pages that
    // get no filter box (the apps' Facebook tab) would otherwise never get
    // a theme class, leaving popups in their default dark style.
    updateTheme();

    // Restore BottomBar opacity when clicked
    document.addEventListener('click', (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const bottomBar = adapter.selectors.bottomBar && target ? target.closest<HTMLElement>(adapter.selectors.bottomBar) : null;
      if (bottomBar) {
        bottomBar.style.opacity = '1';
      }
    });

    // Listen for settings changes
    chrome.storage.onChanged.addListener((changes) => {
      // Platform toggle flipped off — reload so the script re-runs into the
      // disabled branch and tears everything down cleanly.
      if (changes[platformKey] && changes[platformKey].newValue === false) {
        location.reload();
        return;
      }
      if (changes.enabled) {
        globalEnabled = changes.enabled.newValue !== false;
        enabled = globalEnabled && platformEnabled;
        if (enabled) {
          observePosts();
          processExistingPosts();
        }
      }
      if (changes.selectedModel) {
        const newModel = (changes.selectedModel.newValue as string) || 'imbue';
        isLocalModelActive = newModel.startsWith('local:') || false;
      }
      if (changes[descriptionsKey]) {
        void syncFilterPhrases();
        // The AI-detection state is per-platform (this platform's phrases ∩
        // the judged aiPhrases — see aiIntentActiveForSite), so editing this
        // platform's list can flip the sparkle even when the global
        // aiFilterIntent state doesn't change (e.g. removing "AI slop" here
        // while it still exists on another platform). Re-sync it on every
        // list write; this also clears the toggle's transient `pending`.
        refreshAiIndicatorUI().catch(err => console.error('[Bouncer] refreshAiIndicatorUI failed:', err));
        const oldDescs = (changes[descriptionsKey].oldValue as string[] | undefined) || [];
        const newDescs = (changes[descriptionsKey].newValue as string[] | undefined) || [];
        sitePhraseCount = newDescs.length;
        // Only re-evaluate when a phrase was added, not removed. Planting the
        // seed phrase alone must not sweep (phraseAddNeedsReEvaluation): it is
        // not a filter category, and the aiFilterIntent write it provokes runs
        // the sweep below that engages the detectors. Reading the intent state
        // races that write; losing the race sweeps redundantly (the old
        // behavior), never skips a needed sweep.
        if (newDescs.length > oldDescs.length) {
          // Adds that are purely structural ("no retweets", "videos") change
          // nothing the model sees — skip the full pending-UI sweep and just
          // apply the deterministic filters to the visible feed.
          const oldSet = new Set(oldDescs);
          const added = newDescs.filter(p => !oldSet.has(p));
          const onlyStructuralAdded = STRUCTURAL_FILTER_SITES.has(adapter.siteId)
            && added.length > 0
            && added.every(p => structuralFilterKind(p) !== null);
          if (onlyStructuralAdded) {
            applyStructuralFilters();
          } else {
            getStorage(['aiFilterIntent']).then(data => {
              if (phraseAddNeedsReEvaluation(oldDescs, newDescs, data.aiFilterIntent?.aiPhrases)) {
                reEvaluateAllPosts();
              }
            }).catch(err => console.error('[Bouncer] phrase-add re-evaluation check failed:', err));
          }
        } else if (newDescs.length < oldDescs.length) {
          // Phrase(s) removed — via the in-feed chip, the iOS native sheet,
          // the desktop popup, or another tab. Restore the posts that were
          // hidden solely under the removed rules and refresh the rest. This
          // listener is the single restore point: removeFilterPhrase
          // deliberately does NOT run the restore itself (an earlier version
          // did, but this listener fired first and cleared the filtered list
          // out from under it), so every edit source behaves identically.
          const newSet = new Set(newDescs);
          const removed = oldDescs.filter(p => !newSet.has(p));
          if (removed.length > 0) {
            restoreOrRefreshFilteredPosts(removed, 'Filter rule removed; post no longer matches.')
              .catch(err => console.error('[Bouncer] restore after phrase removal failed:', err));
          }
        }
      }
      const excludedKey = excludedAccountsKeyFor(adapter.siteId);
      if (changes[excludedKey]) {
        // Excluded accounts edited — via the "Never filter @x" button, the
        // desktop popup, the native settings sheets, or another tab. Like
        // phrase edits, this listener is the single place either direction
        // takes effect: additions restore that author's filtered posts
        // (evaluatePost skips them from then on); removals re-classify
        // their visible posts.
        const toList = (v: unknown): string[] => Array.isArray(v) ? v.filter((a): a is string => typeof a === 'string') : [];
        const oldList = toList(changes[excludedKey].oldValue);
        const newList = toList(changes[excludedKey].newValue);
        const oldSet = new Set(oldList);
        const newSet = new Set(newList);
        const added = newList.filter(a => !oldSet.has(a));
        const removed = oldList.filter(a => !newSet.has(a));
        if (added.length > 0) restoreFilteredPostsByAccounts(new Set(added));
        if (removed.length > 0) {
          reEvaluatePostsByAccounts(new Set(removed))
            .catch(err => console.error('[Bouncer] re-evaluation after account un-exclude failed:', err));
        }
      }
      if (changes.showWelcomeBanner && changes.showWelcomeBanner.newValue !== true) {
        removeWelcomeTip();
      }
      if (changes.aiIndicatorBadgeDismissed && IS_IOS) {
        // The first-run "REMOVE AI SLOP?" badge was dismissed (first
        // activation, possibly from another platform's webview or desktop) —
        // re-push so the native sheet's badge collapses to the sparkle.
        updateIOSFilteredCount();
      }
      if (changes.aiFilterIntent) {
        // Any write re-syncs the passive AI-detection indicator.
        refreshAiIndicatorUI().catch(err => console.error('[Bouncer] refreshAiIndicatorUI failed:', err));
        // The native iOS sheet's sparkle indicator is the desktop
        // indicator's counterpart: re-push the state so it confirms (and
        // clears its pending dim) on the same writes.
        if (IS_IOS) updateIOSFilteredCount(true);
        // Re-evaluate only when the AI-phrase set itself changed — that's
        // what flips the detectors and changes which phrases are excluded
        // from the filter categories. judgedSetKey-only bookkeeping writes
        // must not re-evaluate (that once caused an endless loop). Loop
        // safety: the intent judgment (detectAiIntent probe / local model)
        // is the single writer, persists only on real set changes, and
        // never re-judges an already-judged set — steady state produces no
        // writes at all.
        const aiPhrasesOf = (v: unknown): string[] => {
          const phrases = (v as AiFilterIntentState | undefined)?.aiPhrases;
          return Array.isArray(phrases) ? phrases : [];
        };
        if (phraseSetKey(aiPhrasesOf(changes.aiFilterIntent.oldValue))
            !== phraseSetKey(aiPhrasesOf(changes.aiFilterIntent.newValue))) {
          reEvaluateAllPosts();
        }
      }
      if (changes.linkedinKeepOnly && keepOnlyAvailable) {
        keepOnlyMode = changes.linkedinKeepOnly.newValue === true;
        setKeepOnlyMode(keepOnlyMode);
        // Flipping the mode inverts every past verdict: restore everything we
        // hid, reset the filtered panel, and re-run the visible feed under the
        // new polarity. Cheap — the backend cache still holds every verdict,
        // only the negation changes.
        document.querySelectorAll<HTMLElement>('[data-filtered-by-extension="true"]').forEach(cell => {
          cell.style.display = '';
          cell.style.visibility = '';
          delete cell.dataset.filteredByExtension;
          // The fade-out before hidePost leaves opacity:0 on the article
          // itself — clear it or restored posts come back invisible.
          const article = cell.matches(adapter.selectors.post)
            ? cell
            : cell.querySelector<HTMLElement>(adapter.selectors.post);
          if (article) {
            article.style.opacity = '';
            article.style.transition = '';
          }
        });
        clearFilteredPosts();
        reEvaluateAllPosts();
      }
      if (changes.filterReplies) {
        filterReplies = changes.filterReplies.newValue !== false;
        if (filterReplies) {
          // Toggling back on: replies the user scrolled past while the
          // setting was off were never submitted; re-evaluate them now.
          reEvaluateAllPosts();
        } else if (adapter.isPermalinkView()) {
          // Toggling off: undo what we'd already hidden on this permalink
          // page so the user sees the replies they wanted without a reload.
          restoreFilteredRepliesOnPage();
        }
      }
      // Only the flag for the page's current scope affects what's on screen.
      const pauseScope = currentPauseScope();
      const pausedKey = filteringPausedKeyFor(adapter.siteId, pauseScope);
      if (changes[pausedKey]) {
        // Apply the .paused class to every filter card (sidebar, bottom,
        // mobile) so a second tab — or this tab after a settings-side toggle
        // — reflects the new state immediately.
        const isPaused = isPausedValue(changes[pausedKey].newValue, pauseScope);
        document.querySelectorAll('.filter-phrases-header').forEach(el => {
          (el as HTMLElement).classList.toggle('paused', isPaused);
        });
        // Unpausing should behave like re-adding all phrase filters. Pausing
        // is paired with restoreOrRefreshFilteredPosts on the originating tab,
        // so we only need to re-evaluate on the false transition here. Skip
        // the re-eval if no phrases are configured — pause only zeros out
        // descriptions in the pipeline, so unpausing an empty list is a no-op
        // and would otherwise flash every visible post grey for nothing.
        if (!isPaused) {
          void (async () => {
            const descs = await getDescriptions(descriptionsKey);
            if (descs.length > 0) reEvaluateAllPosts();
          })();
        }
      }
    });

    // Fallback recovery: periodically check for posts stuck in pending state
    setInterval(() => {
      if (!enabled || getFilteredTabActive() || getFFPageActive()) return;
      if (pendingPosts.size === 0) return;

      const now = Date.now();

      for (const article of pendingPosts) {
        if (!article.isConnected) {
          pendingPosts.delete(article);
          continue;
        }

        if (article.dataset.filteredByExtension) {
          pendingPosts.delete(article);
          continue;
        }
        if (article.dataset.rateLimited === 'true') continue;

        const startTime = parseInt(article.dataset.pendingStartTime || '0', 10);
        if (now - startTime < stuckPostCheckDelay) continue;

        if (processedPosts.has(article)) {
          const content = extractPostContent(article);
          if (content.postUrl && errorPostUrls.has(content.postUrl)) continue;
          processedPosts.delete(article);
          pendingPosts.delete(article);
          processPost(article, true);
        } else {
          // Article stuck in pendingPosts with no active evaluation (e.g. came
          // from reEvaluateAllPosts which clears processedPosts before evaluating).
          // Release it so it's visible at full opacity instead of lingering.
          markPostVerified(article);
        }
      }
    }, stuckPostCheckDelay);

    // Preempt local model inference when user scrolls past the processing post
    let preemptScrollTimeout: ReturnType<typeof setTimeout> | null = null;
    window.addEventListener('scroll', () => {
      if (!isLocalModelActive || !currentlyProcessingPostUrl) return;
      if (preemptScrollTimeout) return; // Already debouncing
      preemptScrollTimeout = setTimeout(() => {
        preemptScrollTimeout = null;
        if (!currentlyProcessingPostUrl) return;

        // Check if the processing post is still in the viewport
        let processingInViewport = false;
        let pendingInViewport = false;
        const allPosts = findPosts();
        for (const article of allPosts) {
          const rect = article.getBoundingClientRect();
          const inViewport = rect.bottom > 0 && rect.top < window.innerHeight;
          if (!inViewport) continue;

          const postUrl = adapter.getPostUrl(article);
          if (postUrl === currentlyProcessingPostUrl) {
            processingInViewport = true;
            break; // No need to preempt
          }
          if (pendingPosts.has(article)) {
            pendingInViewport = true;
          }
        }

        if (!processingInViewport && pendingInViewport) {
          currentlyProcessingPostUrl = null;
          chrome.runtime.sendMessage({ type: 'preemptInference' }).catch(() => {});
        }
      }, 200);
    }, { passive: true });
  }

  // ==================== Message Listener ====================

  chrome.runtime.onMessage.addListener((message: BackgroundToContentMessage, _sender, sendResponse) => {
    switch (message.type) {
      case 'ping':
        sendResponse({ alive: true });
        return;
      case 'latencyUpdate':
      case 'errorStatusUpdate':
        sendResponse({ received: true });
        break;
      case 'reEvaluateErrors': {
        const posts = findPosts();
        let reEvaluatedCount = 0;
        posts.forEach(article => {
          if (article.dataset.filteredByExtension) return;

          const content = extractPostContent(article);
          const isErrorByAttr = !!article.dataset.errorType;
          const isErrorByUrl = content.postUrl && errorPostUrls.has(content.postUrl);

          if (isErrorByAttr || isErrorByUrl) {
            delete article.dataset.errorType;
            if (content.postUrl) {
              errorPostUrls.delete(content.postUrl);
            }
            processedPosts.delete(article);
            processPost(article, true);
            reEvaluatedCount++;
          }
        });
        errorPostUrls.clear();
        sendResponse({ success: true, count: reEvaluatedCount });
        break;
      }
      case 'queueStatusUpdate':
        sendResponse({ received: true });
        break;
      case 'processingPost':
        currentlyProcessingPostUrl = message.postUrl;
        sendResponse({ received: true });
        break;
      case 'evaluationStarted': {
        const article = articleForEvaluation(message.evaluationId);
        if (article) initDetectorStates(article, message.detectorNames);
        sendResponse({ received: true });
        break;
      }
      case 'detectorResponse': {
        const article = articleForEvaluation(message.evaluationId);
        if (article) {
          const status = message.skipped ? 'skipped'
                       : message.error ? 'error'
                       : 'success';
          updateDetectorState(article, message.detectorName, {
            status,
            shouldHide: message.shouldHide,
            reasoning: message.reasoning,
            category: message.category ?? null,
            error: message.error,
            skipReason: message.skipReason,
          });
        } else {
          console.debug('[Bouncer] detectorResponse: no article for id', message.evaluationId);
        }
        sendResponse({ received: true });
        break;
      }
      case 'getPositions': {
        const positions: Record<string, number> = {};
        // Anchor on viewport bottom so "about to be seen" tweets get top
        // priority (classify before the user scrolls them into view) and
        // already-scrolled-past tweets are heavily deprioritized — hiding
        // them after the user has already read them provides no UX benefit.
        const ABOVE_VIEWPORT_PENALTY = 1e6;
        const postUrlsSet = new Set<string>(message.postUrls || []);
        const evaluationIds = message.evaluationIds || [];

        const distanceFor = (article: HTMLElement) => {
          const rect = article.getBoundingClientRect();
          if (rect.bottom <= 0) {
            // Fully above viewport (scrolled past) — penalize.
            return ABOVE_VIEWPORT_PENALTY + (-rect.bottom);
          }
          // In viewport or below — distance from the bottom edge. Tweets
          // just below the fold score ~0 (highest priority); tweets at the
          // top of the viewport score ~vh (still get classified, but after
          // upcoming tweets).
          const postCenter = rect.top + rect.height / 2;
          return Math.abs(postCenter - window.innerHeight);
        };

        const allPosts = findPosts();
        allPosts.forEach(article => {
          const content = extractPostContent(article);
          if (!content.postUrl) return;
          if (postUrlsSet.has(content.postUrl)) {
            positions[content.postUrl] = distanceFor(article);
          }
        });

        // Ads have no permalink so they don't appear in postUrls. Look them up
        // by evaluationId instead — without this, the queue prioritization
        // gives them Infinity distance and processes them dead last.
        for (const id of evaluationIds) {
          const article = articleForEvaluation(id);
          if (article && article.isConnected) {
            positions[id] = distanceFor(article);
          }
        }

        sendResponse({ positions });
        break;
      }
    }
  });

  // Notify background to reset queue state for this page load
  chrome.runtime.sendMessage({ type: 'pageLoad' }).catch(() => {
    // Ignore errors if background isn't ready yet
  });

  // Start when DOM is ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { init().catch(err => console.error('[Bouncer] Init failed:', err)); });
  } else {
    init().catch(err => console.error('[Bouncer] Init failed:', err));
  }
})();
