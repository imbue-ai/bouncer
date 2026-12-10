// All UI injection, modals, alerts, theming, filter phrase management

import { toBlob } from 'html-to-image';
import { asyncHandler } from '../shared/async';
import { cleanReasoning, escapeHtml, formatPostForEvaluation, parseHTML, GUEST_FILTER_LIMIT, AI_DETECTION_SEED_PHRASE, isXWebApp } from '../shared/utils';
import { injectedPostSource, mountSeeMoreRow } from './bluesky-see-more';
import { decideFilterRemoval, AI_DETECTOR_CATEGORIES } from '../shared/filter-removal';
import { init as initPopup } from '../popup/index';
import {
  encodeFilterPackCode, decodeFilterPackCode, buildFilterPackShareUrl,
  FILTER_PACK_SHARE_URL_REGEX, FILTER_PACK_SHARE_URL_BASE, FILTER_PACK_CODE_PREFIX,
  type SharedFilterPack,
} from '../shared/share-encoding';
import type { BackgroundToContentMessage, ContentUIDeps, FilteredPost, PipelineResponse, PostContent, LocalModelStatus, PauseScope } from '../types';
import {
  getStorage, setStorage, getDescriptions, setDescriptions,
  aiIntentActiveForSite,
  getFilteringPaused, setFilteringPaused,
  getExcludedAccounts, setExcludedAccounts, exclusionIdentity, identifiesAccountsByName,
} from '../shared/storage';
import { optionalPlatforms } from '../shared/platforms';
import { SEE_MORE_SHOW_NSFW_KEY } from '../shared/bluesky';
import { getReleaseNote, WELCOME_TIP } from './release-notes';
import { runIOSImportAnimation } from './ios';
import {
  applyBounceAction,
  initBounceQuote,
  sendMissedFeedback,
} from './bounce-quote';

// Dependencies (set by initUI from index.ts)
let _deps: ContentUIDeps;

export function initUI(deps: ContentUIDeps) {
  _deps = deps;
  initBounceQuote(deps);

  // Safari re-injects content scripts when the user changes extension
  // permissions on a tab that's already loaded. The new injection has a
  // fresh module scope, so its filter-container variables are null and the
  // injection guards think no box exists — resulting in duplicate UI.
  // Proactively remove any leftover boxes from a prior injection.
  const stale = document.querySelectorAll(
    '.filter-phrases-sidebar, .filter-phrases-bottom, .filter-phrases-mobile, .filter-phrases-banner'
  );
  console.log('[Bouncer] initUI: clearing', stale.length, 'stale filter box(es) from prior injection');
  stale.forEach((el) => el.remove());

  // Register the single page-wide tooltip-dismissal listener (replaces a
  // per-post capture-phase listener that used to accumulate with each post).
  setupAnnoyingTooltipCloser();

  // Listen for auth state changes from background
  console.log('[Bouncer] initUI: registering onMessage listener for authStateChanged');
  chrome.runtime.onMessage.addListener((message: BackgroundToContentMessage) => {
    if (message.type === 'authStateChanged') {
      console.log('[Bouncer] authStateChanged received:', message);
      isAuthenticated = message.authenticated;
      if (typeof message.isAnonymous === 'boolean') {
        isAnonymous = message.isAnonymous;
      }
      // A real (non-anonymous) sign-in lifts the guest gate; dismiss any popup.
      if (isAuthenticated && !isAnonymous) {
        guestLimitReached = false;
        dismissGuestLimitPopup();
      }
      if (isAuthenticated) {
        refreshFilterBoxesAfterSignIn();
        // Every sign-in path (Google/Apple, anonymous "skip", the settings
        // popup) ends in this broadcast, so it's where new users get the
        // experiment prompt.
        maybeShowExperimentPrompt('signInBroadcast').catch(err =>
          console.error('[Bouncer] Experiment prompt failed:', err));
      } else {
        console.log('[Bouncer] authenticated=false, skipping refresh');
      }
    } else if (message.type === 'guestLimitReached') {
      console.log('[Bouncer] guestLimitReached received');
      guestLimitReached = true;
      showGuestLimitPopup();
      // Re-render boxes into the gated state behind the popup.
      refreshAllFilterBoxes();
    }
  });
}

// Must be called before injecting filter boxes
export { checkAuthStatus };

// ==================== UI State ====================

// Filtered posts storage. Capped: feed tabs live for hours and each entry
// retains a few KB of post text/HTML, so an uncapped array is the dominant
// memory-growth term in the content process. Oldest entries are evicted
// FIFO once the cap is hit — the panel is about recently hidden posts, not
// a permanent archive.
const MAX_FILTERED_POSTS = 500;
const filteredPosts: FilteredPost[] = [];
const filteredPostKeys = new Set<string>();

let filteredTabActive = false;
let filteredModalBackdrop: HTMLElement | null = null;
let filteredViewContainer: HTMLElement | null = null;
let filterPhrasesContainer: HTMLElement | null = null;
let bottomFilterContainer: HTMLElement | null = null;
let mobileFilterContainer: HTMLElement | null = null;
let bottomFilterExpanded = true;
let settingsModal: HTMLElement | null = null;


let activePopup: HTMLElement | null = null;
let activePopupArticle: HTMLElement | null = null;
// Persists across in-place re-renders so the user's tab selection isn't lost
// when a late-arriving detectorResponse triggers a refresh.
let activePopupTab: string | null = null;
let toastContainer: HTMLElement | null = null;
const annoyingReasonsCache: WeakMap<HTMLElement, Promise<{ reasons: string[]; hadImages?: boolean }>> = new WeakMap();

// Track previous count for animation
let previousFilteredCount = 0;

// Track current model loading state

// Track if we've shown the API key warning
let apiKeyWarningShown = false;

// ==================== Auth State ====================

// Open-source / BYOK-only builds (no Imbue backend) have nothing to sign in
// to. Seed `true` so the in-page filter UI never flashes the sign-in screen
// during init, and so even a missing/late getAuthStatus response on Safari
// can't drop us back onto it.
let isAuthenticated = process.env.HAS_IMBUE_BACKEND !== 'true';

// Guest trial state. `isAnonymous` is true when the user chose "Skip for now"
// (Firebase anonymous auth) rather than signing in with Google/Apple.
// `guestLimitReached` gates the UI and post processing once an anonymous user
// has filtered GUEST_FILTER_LIMIT posts (counted persistently in the
// background as `anonFilterCount`).
let isAnonymous = false;
let guestLimitReached = false;

// Whether the guest trial is exhausted — read by the content script to stop
// submitting posts for evaluation.
export function isGuestLimitReached() { return guestLimitReached; }

// Recompute `guestLimitReached` from the persistent count. Only anonymous
// desktop users are ever gated; iOS is always anonymous by design and excluded.
async function refreshGuestLimitState() {
  if (process.env.HAS_IMBUE_BACKEND !== 'true' || !isAnonymous || _deps.IS_IOS) {
    guestLimitReached = false;
    return;
  }
  const { anonFilterCount, selectedModel } = await getStorage(['anonFilterCount', 'selectedModel']);
  // Local models run on-device and don't touch the Imbue backend, so they're
  // exempt from the trial (the pipeline also skips counting them).
  if ((selectedModel || '').startsWith('local:')) {
    guestLimitReached = false;
    return;
  }
  guestLimitReached = (anonFilterCount || 0) >= GUEST_FILTER_LIMIT;
}

// Check auth status from background and cache it
async function checkAuthStatus() {
  if (process.env.HAS_IMBUE_BACKEND !== 'true') {
    isAuthenticated = true;
    return isAuthenticated;
  }
  try {
    const response: { authenticated?: boolean; isSafari?: boolean; isAnonymous?: boolean } = await chrome.runtime.sendMessage({ type: 'getAuthStatus' });
    isAuthenticated = response?.authenticated ?? false;
    isAnonymous = response?.isAnonymous ?? false;
  } catch {
    isAuthenticated = false;
    isAnonymous = false;
  }
  await refreshGuestLimitState();
  return isAuthenticated;
}

// Synchronous Safari detection via user agent. Previously set from an async
// chrome.runtime.sendMessage round-trip, which could race with first render
// and leave the UI showing the Google-branded sign-in even on Safari.
const isSafari = /^((?!chrome|android|crios|fxios|edg|opr).)*safari/i.test(navigator.userAgent);

// Sign-out button: dev builds only, and only on platforms that actually
// have sign-in (iOS uses anonymous auth, no sign-out UI). Inlined at build
// time from .env.{dev,prod}. Xcode injects uppercase "DEV", npm scripts use
// lowercase "dev" — case-insensitive compare covers both.
const IS_DEV_BUILD = (process.env.BOUNCER_ENV || '').toLowerCase() === 'dev';

// Shown when an anonymous guest exhausts their free filters. The no-break
// space glues the em dash to "limit" so a line break lands after the dash,
// not before it.
const GUEST_LIMIT_MESSAGE = "You've reached the guest limit — sign in to keep using Bouncer.";

// Markup for the Google (Chrome) / Apple (Safari) sign-in button, shared by the
// initial prompt, the guest-limit prompt, and the guest-limit popup.
function signinButtonHTML(label: string) {
  if (isSafari) {
    return `<button class="google-signin-btn">${escapeHtml(label)}</button>`;
  }
  return `
    <button class="google-signin-btn">
      <svg class="google-icon" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#4285F4"/>
        <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
        <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05"/>
        <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
      </svg>
      ${escapeHtml(label)}
    </button>`;
}

// Launch sign-in via background script (Google on Chrome, Apple on Safari).
// The button is disabled against double-clicks until the flow resolves, but
// visually returns to its normal color on release — a held pressed look reads
// as lag during the pause before the auth window opens.
async function launchSignIn(btn?: HTMLButtonElement) {
  if (btn) {
    btn.disabled = true;
  }
  try {
    if (isSafari) {
      // Safari: opens sign-in page in a new tab. Auth state change will come via broadcast.
      console.log('[Bouncer] Opening Apple sign-in tab...');
      await chrome.runtime.sendMessage({ type: 'launchAuth' });
      return;
    }
    console.log('[Bouncer] Launching Google sign-in...');
    const response: { success?: boolean } = await chrome.runtime.sendMessage({ type: 'launchAuth' });
    if (response?.success) {
      // Real Google sign-in — clears the guest gate permanently.
      isAuthenticated = true;
      isAnonymous = false;
      guestLimitReached = false;
      dismissGuestLimitPopup();
      // No redraw here: the authStateChanged broadcast that every sign-in
      // ends in is the one thing that redraws the boxes.
      maybeShowExperimentPrompt('signIn').catch(err =>
        console.error('[Bouncer] Experiment prompt failed:', err));
    }
  } catch (err) {
    console.error('[Bouncer] Sign-in failed:', err);
  } finally {
    // On success the surrounding UI is torn down anyway, so this only
    // matters on failure/cancel — re-enable so the user can retry.
    if (btn) {
      btn.disabled = false;
    }
  }
}

// "Skip for now" — sign in anonymously via the background script so the user
// can use Bouncer without a Google/Apple account. While the request is in
// flight, the button's arrow becomes a spinner; on success the surrounding UI
// is torn down anyway, so the arrow is only restored on failure.
async function skipSignIn(btn?: HTMLButtonElement) {
  const arrow = btn?.querySelector<HTMLElement>('.skip-signin-arrow');
  if (btn) btn.disabled = true;
  if (arrow) {
    arrow.textContent = '';
    arrow.classList.add('spinning');
  }
  const restoreArrow = () => {
    if (btn) btn.disabled = false;
    if (arrow) {
      arrow.classList.remove('spinning');
      arrow.textContent = '→';
    }
  };
  try {
    console.log('[Bouncer] Skipping sign-in (anonymous auth)...');
    const response: { success?: boolean } = await chrome.runtime.sendMessage({ type: 'skipAuth' });
    if (response?.success) {
      isAuthenticated = true;
      isAnonymous = true;
      dismissGuestLimitPopup();
      // No redraw here: the authStateChanged broadcast that every sign-in
      // ends in is the one thing that redraws the boxes.
      maybeShowExperimentPrompt('signIn').catch(err =>
        console.error('[Bouncer] Experiment prompt failed:', err));
    } else {
      restoreArrow();
    }
  } catch (err) {
    restoreArrow();
    console.error('[Bouncer] Anonymous sign-in failed:', err);
  }
}

// Destroy and re-create all filter box UIs (after auth state change).
// Query the DOM directly instead of relying on module-local references so we
// also clean up stale nodes left by a previous content-script injection
// (Safari re-injects when the user changes per-site permissions).
/** Redraws the filter boxes after a sign-in. Called only from the
 *  authStateChanged broadcast, which every sign-in path (the box's buttons,
 *  the settings popup) ends in, so a sign-in redraws once: after See more
 *  has its answer for the new user, so the box is drawn with or without it
 *  (beforeSignInRefresh in content/index.ts). */
function refreshFilterBoxesAfterSignIn(): void {
  const t0 = performance.now();
  void (_deps.beforeSignInRefresh?.() ?? Promise.resolve())
    .catch(err => console.error('[Bouncer] See more check failed:', err))
    .then(() => {
      console.log(`[Bouncer] Sign-in: See more answer after ${Math.round(performance.now() - t0)} ms; swapping filter boxes`);
      return swapFilterBoxes(t0);
    })
    .catch(err => console.error('[Bouncer] Filter box swap failed:', err));
}

const FILTER_BOX_CLASSES = ['filter-phrases-sidebar', 'filter-phrases-bottom', 'filter-phrases-mobile', 'filter-phrases-banner'];
const SPACER_CLASS = 'filter-phrases-sidebar-spacer';
const SWAP_BUILD_MAX_MS = 2000; // swap anyway if building hangs
const SWAP_MS = 200;
const SWAP_EASING = 'cubic-bezier(0.2, 0, 0, 1)';

const spacerOf = (box: HTMLElement): HTMLElement | null => {
  const next = box.nextElementSibling;
  return next instanceof HTMLElement && next.classList.contains(SPACER_CLASS) ? next : null;
};

// Elements animating every change in their height (smoothResizes).
const smoothers = new WeakMap<HTMLElement, (fromHeight: number) => void>();

/** Animates every change in an element's height for as long as it's on the
 *  page: content that arrives late (the update banner, a card's topic chips)
 *  grows it smoothly instead of making it jump, and a change mid-animation
 *  retargets from where it is. Resize observations land after layout and
 *  before paint, so a jump is never drawn. Heights are border-box, and the
 *  vertical padding animates with the height (from 0 when growing from 0),
 *  like the injected posts' slideIn. Returns a function that starts the
 *  element at a given height and grows it to its own. Used by the filter
 *  boxes (and their sign-in swap) and the in-feed cards. */
export function smoothResizes(el: HTMLElement, durationMs = SWAP_MS): (fromHeight: number) => void {
  const existing = smoothers.get(el);
  if (existing) return existing;
  const style = getComputedStyle(el);
  const padTop = parseFloat(style.paddingTop) || 0;
  const padBottom = parseFloat(style.paddingBottom) || 0;
  let shown = el.offsetHeight;
  let anim: Animation | null = null;
  // The height the content wants. While animating, the element's height and
  // padding are the animated ones; with overflow hidden, scrollHeight still
  // covers the content, at the current padding.
  const natural = () => {
    if (!anim) return el.offsetHeight;
    const now = getComputedStyle(el);
    const padNow = (parseFloat(now.paddingTop) || 0) + (parseFloat(now.paddingBottom) || 0);
    return el.scrollHeight - padNow + padTop + padBottom + el.offsetHeight - el.clientHeight;
  };
  const animateTo = (from: number, target: number) => {
    const now = getComputedStyle(el);
    const fromPad = from === 0
      ? { paddingTop: '0px', paddingBottom: '0px' }
      : { paddingTop: now.paddingTop, paddingBottom: now.paddingBottom };
    anim?.cancel();
    shown = target;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    el.style.overflow = 'hidden';
    el.style.boxSizing = 'border-box';
    const current = el.animate(
      [{ height: `${from}px`, ...fromPad }, { height: `${target}px`, paddingTop: `${padTop}px`, paddingBottom: `${padBottom}px` }],
      { duration: durationMs, easing: SWAP_EASING },
    );
    anim = current;
    current.finished.then(() => {
      if (anim !== current) return;
      anim = null;
      el.style.overflow = '';
      el.style.boxSizing = '';
      shown = el.offsetHeight;
    }, () => { /* cancelled: retargeted */ });
  };
  const observer = new ResizeObserver(() => {
    if (!el.isConnected) { observer.disconnect(); smoothers.delete(el); return; }
    const target = natural();
    if (Math.abs(target - shown) < 0.5) return;
    animateTo(anim ? el.getBoundingClientRect().height : shown, target);
  });
  observer.observe(el);
  const startFrom = (fromHeight: number) => animateTo(fromHeight, natural());
  smoothers.set(el, startFrom);
  return startFrom;
}

// Same timing as the injected "See more" posts' slideIn.
const FEED_INTRO_MS = 450;

/** Brings an in-feed card in like an injected "See more" post: the gap
 *  opens, the card slides in and fades up, then a brief blue highlight.
 *  The gap grows through smoothResizes, so content that fills the card in
 *  afterwards (topic chips) keeps growing it smoothly. */
export function growIntoFeed(el: HTMLElement): void {
  smoothResizes(el, FEED_INTRO_MS)(0);
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const easing = SWAP_EASING;
  el.animate(
    [{ transform: 'translateX(-24px)', opacity: 0 }, { transform: 'translateX(0)', opacity: 1 }],
    { duration: FEED_INTRO_MS, delay: FEED_INTRO_MS / 3, easing, fill: 'backwards' },
  );
  el.animate(
    [{ backgroundColor: 'rgba(29, 155, 240, 0.12)' }, { backgroundColor: 'rgba(29, 155, 240, 0)' }],
    { duration: 1600, delay: FEED_INTRO_MS, easing: 'ease-out' },
  );
}

/** Replaces the filter boxes in one graceful step, for the sign-in redraw:
 *  the new boxes are built collapsed and invisible next to the old ones
 *  (the usual inject passes, awaited, so they're complete), then each old
 *  box fades out while its new one grows from the old height to its own and
 *  fades in. Fixed boxes (the sidebar's) cross-fade in place; a box in the
 *  page flow fades out first, so the page never holds both. If no new box
 *  gets built, the old ones stay as they were. */
async function swapFilterBoxes(t0: number): Promise<void> {
  const boxClass = (el: Element) => FILTER_BOX_CLASSES.find(c => el.classList.contains(c));
  const leaving = [...document.querySelectorAll<HTMLElement>(FILTER_BOX_CLASSES.map(c => `.${c}`).join(', '))]
    .map(el => ({ el, cls: boxClass(el)! }));
  // Mark the old boxes leaving (their classes, and so their layout, stay):
  // the inject passes don't adopt a leaving box, so new ones get built.
  for (const { el } of leaving) el.classList.add('filter-phrases-leaving');
  filterPhrasesContainer = null;
  bottomFilterContainer = null;
  mobileFilterContainer = null;

  const arriving: HTMLElement[] = [];
  const hiddenSpacers: HTMLElement[] = [];
  const hide = (node: Node) => {
    if (!(node instanceof HTMLElement)) return;
    if (boxClass(node) && !node.classList.contains('filter-phrases-leaving')) {
      arriving.push(node);
      node.style.visibility = 'hidden';
      node.style.height = '0px';
      node.style.overflow = 'hidden';
    } else if (node.classList.contains(SPACER_CLASS) && arriving.includes(node.previousElementSibling as HTMLElement)) {
      hiddenSpacers.push(node);
      node.style.display = 'none';
    }
  };
  // Mutation callbacks run before the next paint, so a new box is never
  // seen before it's hidden.
  const watcher = new MutationObserver(records => records.forEach(r => r.addedNodes.forEach(hide)));
  watcher.observe(document.body, { childList: true, subtree: true });

  const built = _deps.adapter.filterBoxPlacement === 'banner'
    ? Promise.resolve(injectBannerFilterBox())
    : Promise.all([injectFilterPhrasesInputImpl(), injectBottomFilterBoxImpl(), injectMobileFilterBoxImpl()]);
  await Promise.race([built, new Promise(resolve => setTimeout(resolve, SWAP_BUILD_MAX_MS))]);
  watcher.takeRecords().forEach(r => r.addedNodes.forEach(hide));
  watcher.disconnect();
  if (isAuthenticated && !guestLimitReached && _deps.processExistingPosts) {
    _deps.processExistingPosts();
  }
  console.log(`[Bouncer] Sign-in: filter boxes built at ${Math.round(performance.now() - t0)} ms`);

  if (!arriving.length) {
    for (const { el } of leaving) el.classList.remove('filter-phrases-leaving');
    return;
  }
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  await Promise.all(arriving.map(async box => {
    const old = leaving.find(l => l.cls === boxClass(box))?.el;
    const from = old ? old.getBoundingClientRect().height : 0;
    if (old && getComputedStyle(old).position !== 'fixed' && !reduceMotion) {
      await old.animate([{ opacity: 1 }, { opacity: 0 }], { duration: SWAP_MS / 2, easing: 'ease-out', fill: 'forwards' }).finished;
    }
    box.style.height = '';
    // The new spacer takes over from the old one at the same height (the
    // box starts at the old height), then follows the box as it grows.
    const oldSpacer = old ? spacerOf(old) : null;
    if (oldSpacer) oldSpacer.style.display = 'none';
    const newSpacer = spacerOf(box);
    if (newSpacer && hiddenSpacers.includes(newSpacer)) newSpacer.style.display = '';
    box.style.visibility = '';
    if (reduceMotion) {
      old?.remove();
      box.style.overflow = '';
    } else {
      if (old?.isConnected) {
        void old.animate([{ opacity: 1 }, { opacity: 0 }], { duration: SWAP_MS, easing: 'ease-out', fill: 'forwards' })
          .finished.then(() => old.remove(), () => old.remove());
      }
      box.style.overflow = '';
      smoothResizes(box)(from);
      await box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: SWAP_MS, easing: SWAP_EASING }).finished;
    }
  }));
  for (const { el } of leaving) if (el.isConnected && !arriving.some(b => boxClass(b) === boxClass(el))) el.remove();
  console.log(`[Bouncer] Sign-in: filter boxes revealed at ${Math.round(performance.now() - t0)} ms`);
}

function refreshAllFilterBoxes() {
  const existing = document.querySelectorAll(
    '.filter-phrases-sidebar, .filter-phrases-bottom, .filter-phrases-mobile, .filter-phrases-banner'
  );
  console.log('[Bouncer] refreshAllFilterBoxes: removing', existing.length, 'existing box(es)');
  existing.forEach((el) => el.remove());
  filterPhrasesContainer = null;
  bottomFilterContainer = null;
  mobileFilterContainer = null;

  if (_deps.adapter.filterBoxPlacement === 'banner') {
    injectBannerFilterBox();
  } else {
    injectFilterPhrasesInput();
    injectBottomFilterBox();
    injectMobileFilterBox();
  }

  // Trigger post processing now that we're authenticated (but not while the
  // guest trial is exhausted — filtering stays paused until sign-in).
  if (isAuthenticated && !guestLimitReached && _deps.processExistingPosts) {
    _deps.processExistingPosts();
  }
}

// HTML for the initial sign-in state shown inside filter boxes (with the
// "Try it without signing in" guest option).
function getSignInHTML() {
  return `
    <div class="filter-phrases-container">
      <span class="filter-phrases-box-name">Bouncer</span>
      <div class="filter-signin-prompt">
        ${signinButtonHTML(isSafari ? 'Continue with Apple' : 'Continue with Google')}
        <button class="skip-signin-btn">Skip sign-in<span class="skip-signin-arrow" aria-hidden="true">→</span></button>
        <p class="ff-signin-explanation">Signing in helps prevent abuse. We don't collect any identifying data. On-device mode doesn't require sign-in.</p>
      </div>
    </div>
  `;
}

// HTML for the guest-limit state — shown after an anonymous user hits the
// trial limit. Same sign-in button, but no "Skip for now" (trial is used).
function getGuestLimitHTML() {
  return `
    <div class="filter-phrases-container">
      <span class="filter-phrases-box-name">Bouncer</span>
      <div class="filter-signin-prompt">
        ${signinButtonHTML(isSafari ? 'Sign in with Apple' : 'Sign in with Google')}
        <p class="ff-signin-explanation ff-guest-limit-msg">${escapeHtml(GUEST_LIMIT_MESSAGE)}</p>
      </div>
    </div>
  `;
}

// The appropriate gate screen for the current state.
function getGateHTML() {
  return guestLimitReached ? getGuestLimitHTML() : getSignInHTML();
}

// Notice advertising the local model, shown at the bottom of the filter box
// while the user is on the anonymous no-login trial (same population that
// refreshGuestLimitState gates). Hidden again in setupFilterBoxEventHandlers
// if a local model is already selected — local filtering isn't limited.
function guestTrialNoticeHTML() {
  if (process.env.HAS_IMBUE_BACKEND !== 'true' || !isAnonymous || guestLimitReached || _deps.IS_IOS) {
    return '';
  }
  // TODO Millan: figure out if we really want this banner, or if it's unnecessary clutter
  return '';
  // return `
  //   <div class="ff-guest-trial-notice">
  //     <p class="ff-guest-trial-text">No-login trial: ${GUEST_FILTER_LIMIT} filtered posts.</p>
  //     <button class="ff-local-model-cta" type="button">Go unlimited</button>
  //   </div>
  // `;
}

// ==================== Guest-limit popup ====================

let guestLimitPopup: HTMLElement | null = null;

function dismissGuestLimitPopup() {
  if (guestLimitPopup) {
    guestLimitPopup.remove();
    guestLimitPopup = null;
  }
}

// Centered modal sign-in popup. Two variants:
//  - 'signin': the user isn't signed in at all (hasn't chosen Google/Apple or
//    the guest trial). Offers the sign-in button plus the "Trial without
//    signing in" guest option.
//  - 'guestLimit': an anonymous user has exhausted the trial. Offers sign-in
//    only — no skip, since the trial is used up.
// The X or a click on the backdrop dismisses the popup (any gated filter box
// stays gated underneath); the sign-in button runs the normal Google/Apple flow.
function showSignInPopup(variant: 'signin' | 'guestLimit') {
  if (guestLimitPopup && guestLimitPopup.isConnected) return; // idempotent
  dismissGuestLimitPopup();

  const message = variant === 'guestLimit'
    ? GUEST_LIMIT_MESSAGE
    : 'Sign in to use Bouncer.';
  const skipButtonHTML = variant === 'signin'
    ? `<button class="skip-signin-btn">Skip sign-in<span class="skip-signin-arrow" aria-hidden="true">→</span></button>`
    : '';

  const theme = _deps.adapter.getThemeMode();
  const backdrop = document.createElement('div');
  backdrop.className = `bouncer-guest-popup-backdrop ${theme}-mode`;
  backdrop.replaceChildren(parseHTML(`
    <div class="bouncer-guest-popup" role="dialog" aria-modal="true">
      <button class="bouncer-guest-popup-close" aria-label="Close">×</button>
      <p class="bouncer-guest-popup-msg">${escapeHtml(message)}</p>
      ${signinButtonHTML(isSafari ? 'Sign in with Apple' : 'Sign in with Google')}
      ${skipButtonHTML}
    </div>
  `));
  document.body.appendChild(backdrop);
  guestLimitPopup = backdrop;

  backdrop.querySelector('.bouncer-guest-popup-close')
    ?.addEventListener('click', () => dismissGuestLimitPopup());
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) dismissGuestLimitPopup();
  });
  const popupSigninBtn = backdrop.querySelector<HTMLButtonElement>('.google-signin-btn');
  popupSigninBtn?.addEventListener('click', asyncHandler(() => launchSignIn(popupSigninBtn)));
  const popupSkipBtn = backdrop.querySelector<HTMLButtonElement>('.skip-signin-btn');
  popupSkipBtn?.addEventListener('click', asyncHandler(() => skipSignIn(popupSkipBtn)));
}

// Shown the moment an anonymous user crosses the trial limit (broadcast from
// the background). Thin wrapper over the shared popup.
function showGuestLimitPopup() {
  showSignInPopup('guestLimit');
}

// ==================== First-install platform onboarding ====================

let platformOnboardingBackdrop: HTMLElement | null = null;
// Floor for the iframe height; matches the CSS placeholder's ballpark so a
// tiny reported height can't fold the card away.
const ONBOARDING_MIN_HEIGHT = 200;

// One-time popup shown right after install (onInstalled opens x.com, sets
// `showPlatformOnboarding`, and designates that tab), asking whether to also
// activate Bouncer on the optional platforms (YouTube/LinkedIn on the Chrome
// build). Deliberately shown before — and fully independent of — the sign-in
// gate. Chrome-only: on Firefox onInstalled opens onboarding.html as its own
// tab instead (extension iframes in web pages get no chrome.permissions on
// Gecko), so the flag is never set there and this function no-ops.
//
// The dialog body is onboarding.html in an extension iframe rather than
// content-script DOM: chrome.permissions.request() needs a user gesture in an
// extension context, and a gesture doesn't survive a message hop to the
// background — a click inside the iframe satisfies both (same trick as the
// settings modal below). The popup never closes itself — granting platforms
// leaves it up. Only an explicit user dismissal (the Done/Skip button or a
// backdrop click) removes it and clears the flag so it never comes back.
export async function maybeShowPlatformOnboarding(): Promise<void> {
  if (_deps.IS_IOS || chrome._polyfilled) return; // extension-only UI
  if (optionalPlatforms().length === 0) return;   // nothing to offer on this target
  if (platformOnboardingBackdrop?.isConnected) return; // idempotent
  // The background arbitrates which tab may show the popup: only the tab
  // that onInstalled opened (pre-existing x.com tabs never grow one). On
  // Firefox the onboarding runs as its own extension tab instead — the flag
  // is never set there, so the claim always answers false.
  const claim = await chrome.runtime.sendMessage({ type: 'claimPlatformOnboarding' })
    .catch(() => null) as { show?: boolean } | null;
  if (claim?.show !== true) return;
  if (platformOnboardingBackdrop?.isConnected) return; // re-check across the await

  const theme = _deps.adapter.getThemeMode();
  const backdrop = document.createElement('div');
  backdrop.className = `bouncer-onboarding-backdrop ${theme}-mode`;
  const iframe = document.createElement('iframe');
  iframe.className = 'bouncer-onboarding-iframe';
  iframe.src = chrome.runtime.getURL('onboarding.html') + `?theme=${theme}`;
  backdrop.appendChild(iframe);
  document.body.appendChild(backdrop);
  platformOnboardingBackdrop = backdrop;

  // The ONLY way this popup goes away is a user action: the Done/Skip button
  // inside the iframe or a click on the backdrop. There is deliberately no
  // load timeout, no extension-reload lifeline, and nothing that can shrink
  // the card — every such mechanism has at some point fired on a fresh
  // install and folded the popup out from under the user.
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    window.removeEventListener('message', messageHandler);
    setStorage({ showPlatformOnboarding: false }).catch(err =>
      console.error('[Bouncer] Failed to clear platform onboarding flag:', err));
    // Fly the card into the Bouncer box (same flight as importing a filter
    // pack) so it's clear where to go next, then drop the overlay.
    void flyOnboardingIntoBouncer(backdrop, iframe).finally(() => {
      backdrop.remove();
      platformOnboardingBackdrop = null;
      // The experiment prompt deferred to this popup; ask it now.
      maybeShowExperimentPrompt('pageLoad').catch(err =>
        console.error('[Bouncer] Experiment prompt failed:', err));
    });
  };
  const messageHandler = (event: MessageEvent<{ type?: string; height?: number }>) => {
    if (event.source !== iframe.contentWindow || !event.data) return;
    if (event.data.type === 'bouncerOnboardingDone') {
      close();
    } else if (event.data.type === 'bouncerOnboardingResize' && typeof event.data.height === 'number') {
      // Fit to the content, floored so a bogus/early measurement can never
      // collapse the card.
      iframe.style.height = `${Math.max(event.data.height, ONBOARDING_MIN_HEIGHT)}px`;
    }
  };
  window.addEventListener('message', messageHandler);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
}

// Dismissal animation for the platform-onboarding popup: the card shrinks
// into the Bouncer box while the grey backdrop fades, then the box pulses.
// With no Bouncer box on screen it just fades out.
async function flyOnboardingIntoBouncer(backdrop: HTMLElement, card: HTMLElement): Promise<void> {
  // The page is usable again the moment the user dismisses.
  backdrop.style.pointerEvents = 'none';
  const flightMs = 700;
  const easing = 'cubic-bezier(0.22, 0.61, 0.36, 1)';
  const fade = backdrop.animate(
    [{ backgroundColor: 'rgba(0, 0, 0, 0.6)' }, { backgroundColor: 'rgba(0, 0, 0, 0)' }],
    { duration: flightMs, easing, fill: 'forwards' },
  );

  const destEl = pickBouncerFlightTarget();
  const sourceRect = card.getBoundingClientRect();
  const destRect = destEl?.getBoundingClientRect();
  let flight: Animation;
  if (destEl && destRect && destRect.width >= 4 && sourceRect.width >= 4) {
    const dx = destRect.left - sourceRect.left;
    const dy = destRect.top - sourceRect.top;
    const sx = destRect.width / sourceRect.width;
    const sy = destRect.height / sourceRect.height;
    card.style.transformOrigin = 'top left';
    flight = card.animate(
      [
        { transform: 'translate(0, 0) scale(1, 1)', opacity: 1, filter: 'blur(0px)' },
        // Lift slightly off the straight path, as in the import flight.
        { transform: `translate(${dx * 0.5}px, ${dy * 0.5 - Math.min(40, Math.abs(dy) * 0.2)}px) scale(${(1 + sx) / 2}, ${(1 + sy) / 2})`, opacity: 0.95, filter: 'blur(0px)', offset: 0.55 },
        { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, opacity: 0, filter: 'blur(2px)' },
      ],
      { duration: flightMs, easing, fill: 'forwards' },
    );
  } else {
    flight = card.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, fill: 'forwards' });
  }

  // Canceled animations (navigation mid-flight) still fall through to cleanup.
  await Promise.all([flight.finished, fade.finished]).catch(() => {});
  if (destEl?.isConnected) pulseLandingTarget(destEl);
}

// ==================== Experiment opt-in prompt ====================

let experimentPromptBackdrop: HTMLElement | null = null;

// New installs see the prompt only after WELCOME_TIP_POST_LIMIT viewed posts —
// the same count (and the same naive counting) that expires the welcome tip.
// Kept as a separate counter because the tip's stops when the tip is
// dismissed early.
// Unknown until loaded from storage; false once the limit is reached or for
// installs that aren't gated.
let experimentPromptCounting: boolean | null = null;

/** Called for each processed post. Counts toward the new-install gate and
 *  shows the prompt on the post that reaches the limit. */
export async function noteTweetSeenForExperimentPrompt(): Promise<void> {
  if (experimentPromptCounting === false) return;
  const { experimentPromptPostsSeen } = await getStorage(['experimentPromptPostsSeen']);
  if (typeof experimentPromptPostsSeen !== 'number' || experimentPromptPostsSeen >= WELCOME_TIP_POST_LIMIT) {
    experimentPromptCounting = false;
    return;
  }
  experimentPromptCounting = true;
  const next = experimentPromptPostsSeen + 1;
  await setStorage({ experimentPromptPostsSeen: next });
  if (next >= WELCOME_TIP_POST_LIMIT) {
    experimentPromptCounting = false;
    await maybeShowExperimentPrompt('postLimit');
  }
}

const EXPERIMENT_PROMPT_MESSAGE =
  'Would you like to participate in an experiment to help make Bouncer better?';

// One-time Yes/No popup asking browser-extension users to join the
// experiment. Keyed on `experimentOptIn` being absent, and never returns once
// answered — the settings toggle changes the answer from then on.
//
// Installs made since this prompt shipped wait until WELCOME_TIP_POST_LIMIT
// posts have been viewed (`experimentPromptPostsSeen`, seeded to 0 by
// onInstalled; absent for older installs, which aren't gated). Triggers:
//  - 'postLimit': a new install just viewed its last required post. Fires in
//    the tab that counted it, on any platform.
//  - 'signIn' / 'signInBroadcast': right after the user signs in with
//    Google/Apple or creates an anonymous account — 'signIn' from the tab
//    whose button ran the flow, 'signInBroadcast' from the authStateChanged
//    broadcast (covers the settings popup and Safari's sign-in tab). Of the
//    broadcast recipients only the visible tab asks. Reaches existing installs
//    that hadn't signed in yet, and new installs that hit the post limit
//    before signing in.
//  - 'pageLoad': already signed-in users, on visiting x.com.
// The prompt needs a signed-in user (the backend records the answer against
// the Firebase UID). Only the two buttons record an answer; there's no X or
// backdrop dismissal, so the question stays pending until the user picks one.
// Defers to the platform-onboarding popup (which re-invokes this on close) so
// the two never stack. Answering in one tab removes it from the rest via
// storage.onChanged.
export async function maybeShowExperimentPrompt(trigger: 'postLimit' | 'signIn' | 'signInBroadcast' | 'pageLoad'): Promise<void> {
  if (_deps.IS_IOS || chrome._polyfilled) return; // browser extension only
  if (!isAuthenticated) return;
  if (trigger === 'pageLoad' && _deps.adapter.siteId !== 'twitter') return;
  if (trigger === 'signInBroadcast' && document.visibilityState !== 'visible') return;
  if (experimentPromptBackdrop?.isConnected) return; // idempotent
  if (platformOnboardingBackdrop?.isConnected) return; // shown after it closes
  const { experimentOptIn, experimentPromptPostsSeen } =
    await getStorage(['experimentOptIn', 'experimentPromptPostsSeen']);
  if (experimentOptIn !== undefined) return; // already answered
  if (typeof experimentPromptPostsSeen === 'number'
      && experimentPromptPostsSeen < WELCOME_TIP_POST_LIMIT) return; // new install, too early
  // Re-check across the await.
  if (experimentPromptBackdrop?.isConnected || platformOnboardingBackdrop?.isConnected) return;

  const theme = _deps.adapter.getThemeMode();
  const backdrop = document.createElement('div');
  backdrop.className = `bouncer-guest-popup-backdrop ${theme}-mode`;
  backdrop.replaceChildren(parseHTML(`
    <div class="bouncer-guest-popup bouncer-experiment-popup" role="dialog" aria-modal="true">
      <p class="bouncer-guest-popup-msg">${escapeHtml(EXPERIMENT_PROMPT_MESSAGE)}</p>
      <p class="bouncer-experiment-popup-hint">You can leave the experiment at any time in Bouncer settings.</p>
      <div class="bouncer-experiment-popup-buttons">
        <button type="button" class="bouncer-experiment-btn bouncer-experiment-no">No</button>
        <button type="button" class="bouncer-experiment-btn bouncer-experiment-yes">Yes</button>
      </div>
    </div>
  `));
  document.body.appendChild(backdrop);
  experimentPromptBackdrop = backdrop;

  const remove = () => {
    chrome.storage.onChanged.removeListener(onStorageChanged);
    backdrop.remove();
    if (experimentPromptBackdrop === backdrop) experimentPromptBackdrop = null;
  };
  // Answered elsewhere (another tab, or the settings toggle) — drop ours.
  const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    if (areaName === 'local' && changes.experimentOptIn?.newValue !== undefined) remove();
  };
  chrome.storage.onChanged.addListener(onStorageChanged);

  // The background saves the answer (closing the prompt in other tabs) and
  // sends it to the backend. If the message can't be delivered (extension
  // reloaded under this page), save it here so the prompt stays answered;
  // the background sends it on its next connection.
  const answer = (optIn: boolean) => {
    remove();
    chrome.runtime.sendMessage({ type: 'setExperimentOptIn', optIn })
      .catch(() => setStorage({ experimentOptIn: optIn }))
      .catch(err => console.error('[Bouncer] Failed to save experiment opt-in:', err));
  };
  backdrop.querySelector('.bouncer-experiment-yes')?.addEventListener('click', () => answer(true));
  backdrop.querySelector('.bouncer-experiment-no')?.addEventListener('click', () => answer(false));
}

// ==================== NSFW opt-in prompt ====================

let nsfwPromptBackdrop: HTMLElement | null = null;

// Yes/No popup asking whether "See more" may show NSFW posts, shown when the
// NSFW filter drops a search result for a just-added topic (at most once per
// addition; see askNsfwTopics in bluesky-see-more.ts). Yes turns on the
// settings popup's "Show NSFW posts" toggle (bluesky-see-more.ts then slides
// the topic's NSFW posts in); No runs `onDeclined`. Returns whether it asked.
// The Android app asks with a native dialog instead (a No comes back through
// __ff_nsfwPromptDeclined, from BouncerViewModel.answerNsfwPrompt),
// and has its own toggle to undo Yes. Not on iOS yet: there's no toggle there.
// Defers to the experiment and platform-onboarding popups so they never
// stack (this one is just skipped). Turning the toggle on elsewhere (another
// tab, settings) counts as Yes.
const nativeNsfwDeclines = new Map<string, () => void>();
export function showNsfwPrompt(topic: string, onDeclined: () => void): boolean {
  const w = window as Window & {
    __ff_platform?: string;
    AndroidBridge?: Record<string, (arg: string) => void>;
    __ff_nsfwPromptDeclined?: (topic: string) => void;
  };
  if (w.__ff_platform === 'android') {
    if (!w.AndroidBridge?.feedfilterAiSettings) return false;
    w.__ff_nsfwPromptDeclined ??= (declined: string) => {
      const done = nativeNsfwDeclines.get(declined);
      nativeNsfwDeclines.delete(declined);
      done?.();
    };
    nativeNsfwDeclines.set(topic, onDeclined);
    w.AndroidBridge.feedfilterAiSettings(JSON.stringify({ nsfwPrompt: topic }));
    return true;
  }
  if (_deps.IS_IOS || chrome._polyfilled) return false;
  if (nsfwPromptBackdrop?.isConnected) return false;
  if (experimentPromptBackdrop?.isConnected || platformOnboardingBackdrop?.isConnected) return false;

  const theme = _deps.adapter.getThemeMode();
  const backdrop = document.createElement('div');
  backdrop.className = `bouncer-guest-popup-backdrop ${theme}-mode`;
  backdrop.replaceChildren(parseHTML(`
    <div class="bouncer-guest-popup bouncer-experiment-popup" role="dialog" aria-modal="true">
      <p class="bouncer-guest-popup-msg">Some posts about \u201c${escapeHtml(topic)}\u201d are NSFW. Do you want to allow NSFW posts?</p>
      <p class="bouncer-experiment-popup-hint">You can change this at any time in Bouncer settings.</p>
      <div class="bouncer-experiment-popup-buttons">
        <button type="button" class="bouncer-experiment-btn bouncer-experiment-no">No</button>
        <button type="button" class="bouncer-experiment-btn bouncer-experiment-yes">Yes</button>
      </div>
    </div>
  `));
  document.body.appendChild(backdrop);
  nsfwPromptBackdrop = backdrop;

  const remove = () => {
    chrome.storage.onChanged.removeListener(onStorageChanged);
    backdrop.remove();
    if (nsfwPromptBackdrop === backdrop) nsfwPromptBackdrop = null;
  };
  const onStorageChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    if (areaName === 'local' && changes[SEE_MORE_SHOW_NSFW_KEY]?.newValue === true) remove();
  };
  chrome.storage.onChanged.addListener(onStorageChanged);

  backdrop.querySelector('.bouncer-experiment-yes')?.addEventListener('click', () => {
    remove();
    setStorage({ [SEE_MORE_SHOW_NSFW_KEY]: true })
      .catch(err => console.error('[Bouncer] Failed to allow NSFW posts:', err));
  });
  backdrop.querySelector('.bouncer-experiment-no')?.addEventListener('click', () => {
    remove();
    onDeclined();
  });
  return true;
}

// Wire up the sign-in button click handler inside a container.
// launchSignIn handles the platform split (Google popup vs Apple tab).
function setupSignInButton(container: HTMLElement) {
  const signinBtn = container.querySelector<HTMLButtonElement>('.google-signin-btn');
  if (signinBtn) {
    signinBtn.addEventListener('click', asyncHandler(() => launchSignIn(signinBtn)));
  }
  const skipBtn = container.querySelector<HTMLButtonElement>('.skip-signin-btn');
  if (skipBtn) {
    skipBtn.addEventListener('click', asyncHandler(() => skipSignIn(skipBtn)));
  }
}

// ==================== Update Banner ====================

// Shows a "what's new" banner inside the filter box once per version — or,
// on a brand-new install, the one-time welcome tip instead. Reads release
// notes from ./release-notes.ts. Dismissal writes `lastSeenVersion` (or
// clears `showWelcomeBanner`) to chrome.storage.local so the banner stays
// gone. The slot only exists in the post-sign-in filter box, so the welcome
// tip naturally appears after Google sign-in or "Skip sign-in".
async function maybeRenderUpdateBanner(container: HTMLElement): Promise<void> {
  const slot = container.querySelector<HTMLElement>('.bouncer-update-banner-slot');
  if (!slot) return;

  const current = chrome.runtime.getManifest().version;
  const { lastSeenVersion, showWelcomeBanner } = await getStorage(['lastSeenVersion', 'showWelcomeBanner']);

  // A fresh install gets the welcome tip — a single line, no title or
  // bullets. onInstalled already pinned lastSeenVersion to the current
  // version so the two banners never collide.
  const welcome = showWelcomeBanner === true;
  let bodyHTML: string;
  if (welcome) {
    bodyHTML = escapeHtml(WELCOME_TIP);
  } else {
    if (lastSeenVersion === current) return;
    const note = getReleaseNote(current, _deps.IS_IOS ? 'ios' : 'desktop');
    if (!note) {
      // No notes for this version — silently advance so a future version still triggers.
      await setStorage({ lastSeenVersion: current });
      return;
    }
    const bulletsHTML = note.bullets.map(b => `<li>${escapeHtml(b)}</li>`).join('');
    bodyHTML = `<div class="bouncer-update-banner-title">${escapeHtml(note.title)}</div>`
      + `<ul class="bouncer-update-banner-bullets">${bulletsHTML}</ul>`;
  }

  if (welcome) startWelcomeTipCounting();
  const bannerClass = welcome ? 'bouncer-update-banner bouncer-update-banner--welcome' : 'bouncer-update-banner';
  const html = `
    <div class="${bannerClass}" role="status">
      <button type="button" class="bouncer-update-banner-close" aria-label="Dismiss">×</button>
      ${bodyHTML}
    </div>
  `;
  slot.replaceChildren(parseHTML(html));

  const closeBtn = slot.querySelector<HTMLButtonElement>('.bouncer-update-banner-close');
  closeBtn?.addEventListener('click', asyncHandler(async () => {
    await setStorage(welcome ? { showWelcomeBanner: false } : { lastSeenVersion: current });
    document.querySelectorAll('.bouncer-update-banner').forEach(el => el.remove());
  }));
}

// The welcome tip also auto-dismisses after WELCOME_TIP_POST_LIMIT processed
// tweets. A deliberately naive count: re-processed tweets count again and
// concurrent writes can drop increments, which only nudges when it expires.
const WELCOME_TIP_POST_LIMIT = 300;
let welcomeTipCounting = false;

function startWelcomeTipCounting() {
  welcomeTipCounting = true;
}

/** Called for each processed tweet. No-op unless the tip is showing. */
export async function noteTweetSeenForWelcomeTip(): Promise<void> {
  if (!welcomeTipCounting) return;
  const { welcomeTipPostsSeen = 0 } = await getStorage(['welcomeTipPostsSeen']);
  const next = Math.min(WELCOME_TIP_POST_LIMIT, welcomeTipPostsSeen + 1);
  if (next >= WELCOME_TIP_POST_LIMIT) {
    welcomeTipCounting = false;
    // The storage listener in content/index.ts removes the tip from every tab.
    await setStorage({ welcomeTipPostsSeen: WELCOME_TIP_POST_LIMIT, showWelcomeBanner: false });
  } else {
    await setStorage({ welcomeTipPostsSeen: next });
  }
}

/** showWelcomeBanner was cleared (dismissed or auto-expired, in any tab). */
export function removeWelcomeTip() {
  welcomeTipCounting = false;
  document.querySelectorAll('.bouncer-update-banner--welcome').forEach(el => el.remove());
}

// ==================== Placeholder animation ====================

const PLACEHOLDER_PHRASES = ['AI slop', 'politics', 'negativity', 'pessimism', 'thirst traps', 'political outrage', 'posts written by AI', 'ragebait', 'humblebragging', 'virtue signaling', 'idolizing elites', 'Elon Musk'];
// Shown instead while LinkedIn's "Keep only" mode is active: things worth
// keeping in a LinkedIn feed rather than things to remove. Must stay the
// same length as PLACEHOLDER_PHRASES — the ff-placeholder-scroll keyframes
// are generated once from that count and shared by both phrase sets.
const KEEP_ONLY_PLACEHOLDER_PHRASES = ['job openings', 'AI research', 'startup news', 'engineering deep dives', 'career advice', 'product launches', 'industry analysis', 'open source projects', 'machine learning', 'founder stories', 'conference talks'];
const PLACEHOLDER_DURATION = 10; // seconds for full cycle

// The cycling examples depend on the active mode, so the track contents are
// built per render (and swapped in place by setKeepOnlyMode) instead of once
// at module load.
function placeholderTrackItemsHTML(): string {
  const phrases = keepOnlyMode ? KEEP_ONLY_PLACEHOLDER_PHRASES : PLACEHOLDER_PHRASES;
  return [...phrases, phrases[0]].map(p => `<span>${p}</span>`).join('');
}

function placeholderHTML(): string {
  return `<span class="filter-input-wrapper"><textarea rows="1" class="filter-phrases-input"></textarea><span class="filter-placeholder-cycle" aria-hidden="true"><span class="filter-placeholder-track">${placeholderTrackItemsHTML()}</span></span></span>`;
}

// AI-detection indicator, top-right of every authenticated filter box. It
// reports the state AND toggles it — but only through the natural-language
// mechanism itself: clicking while on deletes the phrases that enabled AI
// detection; clicking while off adds the seed phrase (see
// AI_DETECTION_SEED_PHRASE in shared/utils.ts). There is still no override
// switch — the phrase list stays the single source of truth
// (see background/ai-intent.ts).
const aiIndicatorHTML = `
  <button type="button" class="filter-ai-indicator" aria-label="Remove AI-generated content">
    <span class="filter-ai-indicator-label" aria-hidden="true">REMOVE AI SLOP?</span>
    <svg class="filter-ai-indicator-icon" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <path fill="currentColor" d="M12 5.5l1.3 3.6a3.5 3.5 0 0 0 2.1 2.1l3.6 1.3-3.6 1.3a3.5 3.5 0 0 0-2.1 2.1L12 19.5l-1.3-3.6a3.5 3.5 0 0 0-2.1-2.1L5 12.5l3.6-1.3a3.5 3.5 0 0 0 2.1-2.1L12 5.5z"/>
    </svg>
  </button>
`;

function injectPlaceholderKeyframes() {
  const n = PLACEHOLDER_PHRASES.length;
  const step = 100 / n;
  const holdPct = 0.8; // fraction of each step spent holding
  const frames: string[] = [];
  for (let i = 0; i < n; i++) {
    const start = step * i;
    const holdEnd = start + step * holdPct;
    frames.push(`${start}%, ${holdEnd}% { transform: translateY(calc(-1.2em * ${i})); }`);
  }
  frames.push(`100% { transform: translateY(calc(-1.2em * ${n})); }`);
  const style = document.createElement('style');
  const duration = (PLACEHOLDER_DURATION / 5) * n; // scale with phrase count
  style.textContent = `
    @keyframes ff-placeholder-scroll { ${frames.join(' ')} }
    .filter-placeholder-track { animation-duration: ${duration}s; }
  `;
  document.head.appendChild(style);
}

// Inject keyframes on load
injectPlaceholderKeyframes();

// X-style horizontal ellipsis icon used by the settings button on the actions row.
const settingsIconSVG = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g><path d="M3 12c0-1.1.9-2 2-2s2 .9 2 2-.9 2-2 2-2-.9-2-2zm9 2c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm7 0c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2z"></path></g></svg>';

// Pause icon (two bars) for the inline button right of the input.
const pauseIconSVG = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g><path d="M6 5h4v14H6V5zm8 0h4v14h-4V5z"></path></g></svg>';

// Play icon (right-pointing triangle) for the overlay shown while paused.
const playIconSVG = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><g><path d="M8 5v14l11-7z"></path></g></svg>';

// ==================== State Accessors ====================

export function getFilteredPosts() { return filteredPosts; }
export function getFilteredTabActive() { return filteredTabActive; }

// ==================== Filtered Posts ====================

export function clearFilteredPosts() {
  filteredPosts.length = 0;
  filteredPostKeys.clear();
  updateFilteredTabCount();
  // Re-render filtered view if it's currently showing
  if (filteredTabActive && filteredViewContainer) {
    const content = filteredViewContainer.querySelector('.filtered-modal-content');
    if (content) renderFilteredPostsView(content);
  }
}

// ==================== Theme ====================

export function updateTheme() {
  const theme = _deps.adapter.getThemeMode();
  const iosFilteredModal = document.querySelector('.ff-ios-filtered-modal-backdrop');
  const iosPageContainer = _deps.getIOSPageContainer();
  const elements = [filterPhrasesContainer, filteredViewContainer, bottomFilterContainer, mobileFilterContainer, iosPageContainer, iosFilteredModal].filter(Boolean) as Element[];

  for (const el of elements) {
    el.classList.remove('light-mode', 'dim-mode', 'dark-mode');
    el.classList.add(`${theme}-mode`);
  }

  // Also update the document element for CSS selectors that need it. Only
  // touch it when it's wrong: index.ts re-runs this whenever <html>'s class
  // changes (m.facebook.com overwrites the whole class list), so an
  // unconditional remove/add would retrigger itself forever.
  const html = document.documentElement;
  const want = `twitter-${theme}`;
  const stale = ['twitter-light', 'twitter-dim', 'twitter-dark'].filter(c => c !== want && html.classList.contains(c));
  if (stale.length) html.classList.remove(...stale);
  if (!html.classList.contains(want)) html.classList.add(want);
}

// ==================== Sidebar Filter ====================

// Whether the filter cards should stay on the page. X's composer (opened by
// Share filters, bounce-quote, or the user) routes to /compose/... while
// rendering as a modal over the feed, so the card stays put there instead of
// flickering out until the composer closes. Gates injection as well as
// removal: X re-renders the page behind the composer (e.g. when the "Discard
// post?" sheet opens), detaching the card, so it must be able to re-inject
// on /compose/. Post processing still follows shouldProcessCurrentPage alone.
/** Which pause flag governs the current page (see PlatformAdapter.isExtendedPage). */
export function currentPauseScope(): PauseScope {
  return _deps.adapter.isExtendedPage?.() ? 'extended' : 'core';
}

/** Scope whose paused state the filter cards currently show. Tracked so SPA
 *  navigation between a core and an extended page — which keeps the same card
 *  mounted — can repaint the card's .paused class. */
let renderedPauseScope: PauseScope | null = null;

/** Repaint every filter card's .paused class from the current page's scope. */
export async function syncPausedClassToPage(): Promise<void> {
  const scope = currentPauseScope();
  renderedPauseScope = scope;
  const paused = await getFilteringPaused(_deps.adapter.siteId, scope);
  if (currentPauseScope() !== scope) return; // navigated again mid-read
  document.querySelectorAll('.filter-phrases-header').forEach(el => {
    (el as HTMLElement).classList.toggle('paused', paused);
  });
}

function shouldKeepFilterUI(): boolean {
  return _deps.adapter.shouldProcessCurrentPage()
    || window.location.pathname.startsWith('/compose/');
}

function updateSidebarFilterVisibility() {
  if (!filterPhrasesContainer || !filterPhrasesContainer.isConnected) return;

  if (!shouldKeepFilterUI()) {
    filterPhrasesContainer.remove();
    filterPhrasesContainer = null;
  }
}

// LinkedIn (browser only) "keep only" mode. Cached here for synchronous
// label rendering; loaded and kept current from content/index.ts (init and
// its storage-change listener) via setKeepOnlyMode. Always false elsewhere —
// the selector below is only rendered on LinkedIn.
let keepOnlyMode = false;

export function setKeepOnlyMode(on: boolean) {
  keepOnlyMode = on;
  document.querySelectorAll<HTMLElement>('.filter-mode-select').forEach(sel => {
    sel.querySelector('.filter-mode-option--filter')?.classList.toggle('active', !on);
    sel.querySelector('.filter-mode-option--keep')?.classList.toggle('active', on);
  });
  // The cycling placeholder examples are mode-specific (things to remove vs
  // things to keep) — swap the track contents in place. Both phrase sets have
  // the same count, so the shared keyframes keep lining up mid-animation.
  document.querySelectorAll<HTMLElement>('.filter-placeholder-track:not(.bsky-see-more-track)').forEach(track => {
    track.replaceChildren(parseHTML(placeholderTrackItemsHTML()));
  });
  // Mirrors the class buildFilterContainerHTML sets at render time; CSS in
  // linkedin.css hides filter-out-only chrome (the "REMOVE AI SLOP?"
  // indicator) while keep-only is active.
  document.querySelectorAll<HTMLElement>('.filter-phrases-container').forEach(c => {
    c.classList.toggle('ff-keep-only', on);
  });
  syncModeFanOverflow();
}

// The mode selector's expanded fan is a pure overlay — the inactive option is
// absolutely positioned (linkedin.css) so hovering never widens the selector
// and nudges the phrase input after it. CSS therefore can't size the shared
// hover backdrop to an inactive label that's wider than the active one;
// measure the overflow and hand it to the stylesheet as --ff-fan-extra.
// Called on filter-box setup and from setKeepOnlyMode (swapping .active
// changes which label overflows).
function syncModeFanOverflow() {
  document.querySelectorAll<HTMLElement>('.filter-mode-select').forEach(sel => {
    const active = sel.querySelector<HTMLElement>('.filter-mode-option.active');
    if (!active) return;
    const activeWidth = active.getBoundingClientRect().width;
    const extra = Math.max(0, ...Array.from(
      sel.querySelectorAll<HTMLElement>('.filter-mode-option'),
      o => o.getBoundingClientRect().width - activeWidth,
    ));
    sel.style.setProperty('--ff-fan-extra', `${extra}px`);
  });
}

// LinkedIn (browser only) gets a mode selector where the static "Filter out"
// label normally sits. Collapsed it shows just the active mode; hovering fans
// both options out vertically around that spot ("Filter out" up, "Keep only"
// down — see .filter-mode-select in linkedin.css) and clicking one selects
// that mode. Everywhere else (other platforms, the iOS app) the label stays
// a plain span.
function buildModeLabelHTML(): string {
  if (_deps.adapter.siteId !== 'linkedin' || _deps.IS_IOS) {
    return '<span class="filter-phrases-label">Filter out</span>';
  }
  return `
    <span class="filter-phrases-label filter-mode-select">
      <button type="button" class="filter-mode-option filter-mode-option--filter${keepOnlyMode ? '' : ' active'}" title="Hide posts that match your phrases">Filter out</button>
      <button type="button" class="filter-mode-option filter-mode-option--keep${keepOnlyMode ? ' active' : ''}" title="Hide everything except posts that match your phrases">Keep only</button>
    </span>`;
}

interface FilterContainerInitialState {
  hasPhrases?: boolean;
  paused?: boolean;
}

function buildFilterContainerHTML(showSignOut = false, initial: FilterContainerInitialState = {}): string {
  const placeholderHidden = initial.hasPhrases === true;
  const placeholderClass = placeholderHidden
    ? 'filter-placeholder-cycle hidden'
    : 'filter-placeholder-cycle';
  const placeholderMarkup = placeholderHTML()
    .replace('filter-placeholder-cycle', placeholderClass);
  const paused = initial.paused === true;
  const headerClass = paused ? 'filter-phrases-header paused' : 'filter-phrases-header';
  return `
    <div class="filter-phrases-container${keepOnlyMode ? ' ff-keep-only' : ''}">
      <div class="bouncer-update-banner-slot"></div>
      <div class="filter-phrases-title-row">
        <span class="filter-phrases-box-name">Bouncer</span>
        ${aiIndicatorHTML}
      </div>
      <div class="${headerClass}">
        ${buildModeLabelHTML()}
        <span class="filter-phrases-list"></span>
        <span class="filter-phrases-and-input">
          <span class="filter-phrases-and">and</span>
          ${placeholderMarkup}
          <button class="filter-pause-btn" type="button" aria-label="Pause filtering">${pauseIconSVG}</button>
        </span>
        <div class="filter-paused-overlay">
          <button class="filter-paused-play-btn" type="button" aria-label="Resume filtering">${playIconSVG}</button>
        </div>
      </div>
      ${_deps.adapter.siteId === 'twitter' ? '<div class="bsky-see-more-row"></div>' : ''}
      ${guestTrialNoticeHTML()}
      <div class="filter-model-loading" style="display: none;">
        <div class="model-loading-text">Loading model...</div>
        <div class="model-loading-progress">
          <div class="model-loading-progress-fill"></div>
        </div>
      </div>
      <div class="filter-phrases-actions">
        <div class="filter-phrases-actions-left">
          <button class="filtered-toggle-btn">
            <span class="filtered-toggle-text">View filtered</span>
            <span class="filtered-toggle-count">(0)</span>
          </button>
          <button class="filter-pack-share-btn" type="button" aria-label="Share your filters">Share filters</button>
        </div>
        <div class="filter-phrases-actions-right">
          <button class="filter-settings-btn" type="button" aria-label="Settings">${settingsIconSVG}</button>
          ${showSignOut ? '<button class="filter-signout-btn" style="font-size:12px;color:#71767b;background:none;border:none;cursor:pointer;padding:2px 0;">Sign out</button>' : ''}
        </div>
      </div>
    </div>
  `;
}

// Mirrors Twitter's fixed search-bar pattern. The filter box is `position: fixed`
// so it doesn't scroll with the page; we set width/left inline to match the
// sidebar wrapper, and add a sibling spacer whose height tracks the filter box
// so flow content (Premium, News) doesn't slide under us at scroll=0.
function setupFixedInWrapper(filterBox: HTMLElement, wrapper: HTMLElement): void {
  const spacer = document.createElement('div');
  spacer.className = 'filter-phrases-sidebar-spacer';
  spacer.setAttribute('aria-hidden', 'true');
  filterBox.after(spacer);

  // Spacer is box height + a small gap. On Home, Twitter's search-bar
  // placeholder sits in flow above the box and absorbs the area between the
  // viewport top and the box's `top: 70px`; on Explore there's no placeholder
  // so we reserve ~70px more ourselves. Probe `hasSearchBar` live so SPA
  // navigation between Home and Explore swaps the gap correctly (the
  // wrapper-childList observer below re-runs this when Twitter mutates).
  const syncSpacerHeight = () => {
    const hasSearchBar = !!wrapper.querySelector('[data-testid="SearchBox_Search_Input"]');
    const gapBelow = hasSearchBar ? 17 : 87;
    spacer.style.height = `${filterBox.offsetHeight + gapBelow}px`;
  };
  const syncBoxPosition = () => {
    const rect = wrapper.getBoundingClientRect();
    filterBox.style.left = `${rect.left}px`;
    filterBox.style.width = `${rect.width}px`;
    // Wrapper's vertical position relative to viewport can change too (window
    // resize, header collapse), which affects the spacer height calculation.
    syncSpacerHeight();
  };
  syncSpacerHeight();
  syncBoxPosition();
  // Layout may not have settled when we measure synchronously inside a
  // MutationObserver callback (e.g. during SPA navigation, the box's content
  // hasn't laid out yet so its bounding-rect height is 0). Re-measure once a
  // frame after the browser has a chance to do layout.
  requestAnimationFrame(syncSpacerHeight);

  const boxResize = new ResizeObserver(syncSpacerHeight);
  boxResize.observe(filterBox);
  const wrapperResize = new ResizeObserver(syncBoxPosition);
  wrapperResize.observe(wrapper);
  // Wrapper's `left` can change without its size changing (window resize that
  // doesn't change the sidebar width but shifts it horizontally, e.g. when
  // the primary column gets narrower). Listen for window resize too.
  window.addEventListener('resize', syncBoxPosition);

  // Watch the wrapper's children: disconnect when our box leaves the DOM, and
  // otherwise re-sync the spacer. Twitter populates the wrapper asynchronously
  // on SPA navigation (e.g. Home → Explore → Home), so siblings can appear or
  // disappear around our spacer after we've already sized it — without this,
  // a stale measurement leaves news/premium content peeking under the box.
  const lifecycle = new MutationObserver(() => {
    if (!filterBox.isConnected) {
      boxResize.disconnect();
      wrapperResize.disconnect();
      lifecycle.disconnect();
      window.removeEventListener('resize', syncBoxPosition);
      spacer.remove();
      return;
    }
    syncSpacerHeight();
  });
  lifecycle.observe(filterBox.parentNode!, { childList: true });
}

// Twitter's right-sidebar wrapper that holds the scrolling content (Premium,
// News, Trending). On the Home page it also contains the fixed search bar at
// the top; on Explore the search bar lives in the main column instead, but the
// same wrapper is still the first child of sidebarContent. Returns the first
// non-Bouncer child of sidebarContent.
function findSidebarWrapper(sidebarContent: Element): HTMLElement | null {
  for (const child of Array.from(sidebarContent.children)) {
    if (child instanceof HTMLElement
        && !child.classList.contains('filter-phrases-sidebar')) {
      return child;
    }
  }
  return null;
}

// Pre-fetch every bit of persisted state the filter card's first paint
// depends on. Callers (inject*) await this BEFORE inserting the container so
// the user never sees the template defaults flash to the persisted state on
// page-switch reinjection.
interface FilterCardInitialState {
  descriptions: string[];
  paused: boolean;
}
async function loadFilterCardInitialState(): Promise<FilterCardInitialState> {
  const siteId = _deps.adapter.siteId;
  const scope = currentPauseScope();
  renderedPauseScope = scope;
  const [descriptions, paused] = await Promise.all([
    getDescriptions(_deps.descriptionsKey),
    getFilteringPaused(siteId, scope),
  ]);
  return { descriptions, paused };
}

// Fill in the (still off-DOM) filter card's phrase list with the user's
// saved phrases. Mirrors what syncFilterPhrases would do later, but on the
// detached element so the first paint already looks right.
function paintInitialPhrasesList(card: HTMLElement, state: FilterCardInitialState): void {
  const list = card.querySelector<HTMLElement>('.filter-phrases-list');
  if (!list) return;
  renderPhrasesInContainer(list, state.descriptions);
}

export function injectFilterPhrasesInput(): void {
  void injectFilterPhrasesInputImpl();
}
async function injectFilterPhrasesInputImpl() {
  const existingInDom = document.querySelectorAll('.filter-phrases-sidebar:not(.filter-phrases-leaving)').length;
  // Adopt any existing node in the DOM (may have been created by a previous
  // content-script injection whose module state is gone).
  if (!filterPhrasesContainer || !filterPhrasesContainer.isConnected) {
    filterPhrasesContainer = document.querySelector<HTMLElement>('.filter-phrases-sidebar:not(.filter-phrases-leaving)');
  }
  if (filterPhrasesContainer && filterPhrasesContainer.isConnected) {
    console.log('[Bouncer] injectFilterPhrasesInput: adopting existing box (DOM count=', existingInDom, ')');
    updateSidebarFilterVisibility();
    return;
  }
  // Don't inject on non-applicable pages. This runs on every DOM change, so
  // nothing is logged until there's a box to create.
  if (!shouldKeepFilterUI()) return;

  const sidebar = document.querySelector(_deps.adapter.selectors.sidebar);
  if (!sidebar) return;
  const sidebarContent = _deps.adapter.selectors.sidebarContent
    ? sidebar.querySelector(_deps.adapter.selectors.sidebarContent)
    : sidebar;
  if (!sidebarContent) return;
  console.log('[Bouncer] injectFilterPhrasesInput: will create new box (DOM count before=', existingInDom, ')');

  // Preferred target: inside the sidebar wrapper so our z-index can sit between
  // the fixed search bar (z=2, Home only) and scrolling content (z=0). Falls
  // back to the top of sidebarContent if the wrapper can't be found.
  // In-flow adapters: sidebarContent is already a sticky column of cards, so
  // the box goes in as its first card — no fixed positioning or spacer.
  const inFlow = !!_deps.adapter.sidebarInFlow;
  const wrapper = inFlow ? null : findSidebarWrapper(sidebarContent);
  let insertParent: Element;
  let insertBeforeRef: Node | null;
  let usingWrapper = false;
  if (wrapper) {
    // When the wrapper contains Twitter's fixed search bar (Home), insert AFTER
    // the search bar (children[0]) and its 53px spacer (children[1]) — i.e. as
    // the third child, before the Premium card. On Explore the search bar is
    // in the main column, so insert at the top of the wrapper.
    const hasSearchBar = !!wrapper.querySelector('[data-testid="SearchBox_Search_Input"]');
    const children = Array.from(wrapper.children);
    insertParent = wrapper;
    insertBeforeRef = hasSearchBar ? (children[2] ?? null) : (children[0] ?? null);
    usingWrapper = true;
  } else {
    insertParent = sidebarContent;
    insertBeforeRef = inFlow && _deps.adapter.getSidebarInsertBefore
      ? _deps.adapter.getSidebarInsertBefore(sidebarContent)
      : sidebarContent.firstChild;
  }
  // Create the filter phrases container
  filterPhrasesContainer = document.createElement('div');
  filterPhrasesContainer.className = usingWrapper
    ? 'filter-phrases-sidebar filter-phrases-sidebar--in-wrapper'
    : inFlow ? 'filter-phrases-sidebar filter-phrases-sidebar--in-flow' : 'filter-phrases-sidebar';
  // linkedin adaptation: raise z-index so LinkedIn promoted/ad cards in the
  // right rail don't overlap the filter box.
  if (_deps.adapter.siteId === 'linkedin') {
    filterPhrasesContainer.classList.add('filter-phrases-sidebar--linkedin');
  }
  // facebook adaptation: see facebook.css (z-index over the right rail's
  // ads, no Twitter gap fill, no share button).
  if (_deps.adapter.siteId === 'facebook') {
    filterPhrasesContainer.classList.add('filter-phrases-sidebar--facebook');
  }

  if (process.env.HAS_IMBUE_BACKEND === 'true' && (!isAuthenticated || guestLimitReached)) {
    filterPhrasesContainer.replaceChildren(parseHTML(getGateHTML()));
    insertParent.insertBefore(filterPhrasesContainer, insertBeforeRef);
    if (usingWrapper && wrapper) setupFixedInWrapper(filterPhrasesContainer, wrapper);
    updateTheme();
    setupSignInButton(filterPhrasesContainer);
    updateSidebarFilterVisibility();
    return;
  }

  // Hide the dev sign-out affordance entirely on open-source builds — there's
  // no Imbue auth session to terminate, and the post-signout `isAuthenticated
  // = false` would otherwise drop the user onto the sign-in screen with no
  // way back (we never re-authenticate, since `launchAuth` is also a no-op).
  const showSignOut = IS_DEV_BUILD && !_deps.IS_IOS && process.env.HAS_IMBUE_BACKEND === 'true';
  console.log('[Bouncer] Signout button check: IS_DEV_BUILD=', IS_DEV_BUILD,
    'IS_IOS=', _deps.IS_IOS,
    'HAS_IMBUE_BACKEND=', process.env.HAS_IMBUE_BACKEND,
    'BOUNCER_ENV=', process.env.BOUNCER_ENV,
    '→ showSignOut=', showSignOut);

  // Pre-fetch every bit of state the first paint depends on so the user sees
  // the right card immediately, never the template defaults snapping to the
  // persisted state. The container is only inserted into the DOM AFTER this
  // resolves.
  const initialState = await loadFilterCardInitialState();
  // The DOM might have changed during the await (another inject pass might
  // have created the box). If so, bail.
  if (filterPhrasesContainer.isConnected) return;
  filterPhrasesContainer.replaceChildren(parseHTML(buildFilterContainerHTML(showSignOut, {
    hasPhrases: initialState.descriptions.length > 0,
    paused: initialState.paused,
  })));
  paintInitialPhrasesList(filterPhrasesContainer, initialState);

  // Insert at the chosen target (inside the wrapper, or fallback at top of sidebarContent)
  insertParent.insertBefore(filterPhrasesContainer, insertBeforeRef);
  if (usingWrapper && wrapper) setupFixedInWrapper(filterPhrasesContainer, wrapper);

  // Apply theme and update count
  updateTheme();
  updateFilteredTabCount();

  setupFilterBoxEventHandlers(filterPhrasesContainer);
  maybeRenderUpdateBanner(filterPhrasesContainer).catch(err =>
    console.error('[UI] maybeRenderUpdateBanner failed (sidebar):', err));

  // Sign out button (dev builds on Safari/Chrome — iOS has no sign-in)
  const signOutBtn = filterPhrasesContainer.querySelector('.filter-signout-btn');
  if (signOutBtn) {
    signOutBtn.addEventListener('click', asyncHandler(async () => {
      console.log('[Bouncer] Signing out...');
      const res: unknown = await chrome.runtime.sendMessage({ type: 'signOut' });
      console.log('[Bouncer] Sign out result:', res);
      isAuthenticated = false;
      refreshAllFilterBoxes();
    }));
  }

  // Update visibility based on current page
  updateSidebarFilterVisibility();
}

// Sync every AI-detection indicator on the page to the inferred AI-removal
// intent FOR THIS PLATFORM — the sparkle is on only when one of this
// platform's own phrases engages detection, so "AI slop" on X doesn't light
// LinkedIn's indicator. Called on filter-box setup and from the
// storage-change listener in content/index.ts whenever aiFilterIntent OR
// this platform's phrase list is written — any such write also clears the
// transient `pending` set by a click.
export async function refreshAiIndicatorUI(): Promise<void> {
  if (!_deps) return;
  const [data, sitePhrases] = await Promise.all([
    getStorage(['aiFilterIntent', 'aiIndicatorBadgeDismissed']),
    getDescriptions(_deps.descriptionsKey),
  ]);
  const on = aiIntentActiveForSite(data, sitePhrases);
  // First-run onboarding: the indicator wears a "REMOVE AI" pill badge until
  // the first time detection turns on, then reverts to the plain sparkle
  // forever (the dismissal is persisted, so toggling back off won't revive it).
  if (on && !data.aiIndicatorBadgeDismissed) {
    void setStorage({ aiIndicatorBadgeDismissed: true });
  }
  const showBadge = !on && !data.aiIndicatorBadgeDismissed;
  document.querySelectorAll<HTMLElement>('.filter-ai-indicator').forEach(row => {
    row.classList.toggle('on', on);
    row.classList.toggle('with-badge', showBadge);
    row.classList.remove('pending');
    row.title = on
      ? 'Removing AI-generated content — your filter phrases ask for it. Click to stop (removes those phrases).'
      : `Click to remove AI-generated content from your feed (adds the filter phrase "${AI_DETECTION_SEED_PHRASE}").`;
  });
}

// Toggle AI detection through the phrase mechanism — the indicator's click
// action. Per-platform, like the indicator itself. On → off: delete every
// phrase that enables AI detection from THIS platform's list (the intent
// state prunes instantly if the phrase exists nowhere else; other platforms
// keep their own state). Off → on: add the seed phrase to this platform's
// list; the backend judges it and the first response engages detection.
// `pending` bridges the round trip and is cleared by refreshAiIndicatorUI on
// the resulting state/phrase-list write. Exported for the iOS native sheet's
// sparkle indicator, which drives the same mechanism through the
// __ff_toggleAiDetection bridge (see content/ios.ts).
export async function toggleAiDetectionViaPhrases(): Promise<void> {
  document.querySelectorAll<HTMLElement>('.filter-ai-indicator')
    .forEach(el => el.classList.add('pending'));

  const [data, sitePhrases] = await Promise.all([
    getStorage(['aiFilterIntent']),
    getDescriptions(_deps.descriptionsKey),
  ]);
  const aiPhrases = data.aiFilterIntent?.aiPhrases;
  if (Array.isArray(aiPhrases) && aiPhrases.length > 0) {
    const aiKeys = new Set(aiPhrases.map(p => p.trim().toLowerCase()));
    const next = sitePhrases.filter(d => !aiKeys.has(d.trim().toLowerCase()));
    if (next.length !== sitePhrases.length) {
      await setDescriptions(_deps.descriptionsKey, next);
      void syncFilterPhrases();
      return;
    }
  }
  await addFilterPhrase(AI_DETECTION_SEED_PHRASE);
}

// Common event handler setup for filter boxes (sidebar and bottom)
function setupFilterBoxEventHandlers(container: HTMLElement) {
  // Idempotency guard: a re-entrant inject (e.g. handleDOMMutation firing
  // mid-refresh) would otherwise attach two click handlers and every user
  // click would toggle the filtered modal on then immediately off.
  if ((container as HTMLElement & { __ffWired?: boolean }).__ffWired) return;
  (container as HTMLElement & { __ffWired?: boolean }).__ffWired = true;
  smoothResizes(container);
  const seeMoreRow = container.querySelector<HTMLElement>('.bsky-see-more-row');
  if (seeMoreRow) mountSeeMoreRow(seeMoreRow);

  const phrasesListContainer = container.querySelector('.filter-phrases-list')!;
  const input = container.querySelector<HTMLTextAreaElement>('.filter-phrases-input')!;
  const placeholderCycle = container.querySelector('.filter-placeholder-cycle');
  const toggleBtn = container.querySelector('.filtered-toggle-btn')!;
  const settingsBtn = container.querySelector('.filter-settings-btn')!;

  // Seed the AI-detection indicator (kept fresh afterwards by the
  // storage-change listener in content/index.ts) and wire its click-toggle.
  refreshAiIndicatorUI().catch(err => console.error('[UI] Failed to load AI indicator state:', err));
  container.querySelector<HTMLElement>('.filter-ai-indicator')
    ?.addEventListener('click', asyncHandler(() => toggleAiDetectionViaPhrases()));

  // Show/hide animated placeholder based on input state and existing phrases
  function updatePlaceholderVisibility() {
    if (!placeholderCycle) return;
    const hasPhrases = phrasesListContainer.children.length > 0;
    const hasText = input.value.length > 0;
    placeholderCycle.classList.toggle('hidden', hasPhrases || hasText);
  }
  // Auto-grow the textarea so long phrases wrap onto additional lines.
  // With box-sizing: border-box the `height` value includes borders, but
  // scrollHeight only covers content + padding — so we add the border back
  // in, otherwise the field visibly shrinks by the border width on the
  // first keystroke.
  //
  // Once the text actually does wrap, push the whole .filter-phrases-and-
  // input onto its own row in the header. Without this, the input shares
  // the row with "Filter out" and any chips, so a long phrase wraps many
  // times at a narrow column width — typing a sentence feels chopped up.
  // Giving the input the full row width as soon as a wrap is detected lets
  // long phrases extend naturally. The class is sticky for the editing
  // session and only clears when the field empties out (e.g. after submit
  // or backspace-to-empty), which avoids oscillating around the wrap
  // boundary as characters are added/removed near the threshold.
  const headerEl = container.querySelector<HTMLElement>('.filter-phrases-header');
  function autosizeInput() {
    input.style.height = 'auto';
    const borderY = input.offsetHeight - input.clientHeight;
    input.style.height = `${input.scrollHeight + borderY}px`;

    if (!headerEl) return;
    if (input.value === '') {
      headerEl.classList.remove('input-wraps');
      return;
    }
    if (headerEl.classList.contains('input-wraps')) return;

    const lineHeightPx = parseFloat(getComputedStyle(input).lineHeight) || 22;
    const wrapped = input.scrollHeight > lineHeightPx * 1.5;
    if (wrapped) {
      headerEl.classList.add('input-wraps');
      // Re-measure after the class takes effect: the input now has the
      // full row width, so its scrollHeight will drop back toward one
      // line for short-ish phrases. Keep the height honest either way.
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight + borderY}px`;
    }
  }
  input.addEventListener('input', () => {
    updatePlaceholderVisibility();
    autosizeInput();
  });

  // Settings button click
  settingsBtn.addEventListener('click', () => showSettingsModal());

  // "Filter out" / "Keep only" mode selector — the buttons only exist on
  // LinkedIn browser builds (see buildModeLabelHTML). Each mode keeps its own
  // phrase list: the active one lives in descriptions_linkedin, the inactive
  // one is stashed in linkedinInactiveModePhrases, and switching modes swaps
  // them. All three keys go in one storage write so the change listener in
  // content/index.ts (which flips the labels and re-evaluates the feed) sees
  // the new mode and its list together, never a mixed state.
  syncModeFanOverflow();
  container.querySelectorAll<HTMLButtonElement>('.filter-mode-option').forEach(btn => {
    btn.addEventListener('click', asyncHandler(async () => {
      const wantKeepOnly = btn.classList.contains('filter-mode-option--keep');
      if (wantKeepOnly === keepOnlyMode) return;
      // Choice made — collapse the fan. It's pure :hover CSS, so without this
      // it would stay open until the pointer wanders off. The class suppresses
      // the hover rules (see linkedin.css) and mouseleave re-arms them.
      const select = btn.closest<HTMLElement>('.filter-mode-select');
      if (select) {
        select.classList.add('filter-mode-select--collapsed');
        select.addEventListener('mouseleave', () => {
          select.classList.remove('filter-mode-select--collapsed');
        }, { once: true });
      }
      const [currentPhrases, stash] = await Promise.all([
        getDescriptions(_deps.descriptionsKey),
        getStorage(['linkedinInactiveModePhrases']),
      ]);
      await setStorage({
        linkedinKeepOnly: wantKeepOnly,
        [_deps.descriptionsKey]: stash.linkedinInactiveModePhrases || [],
        linkedinInactiveModePhrases: currentPhrases,
      });
    }));
  });

  // Guest-trial notice: the CTA deep-links to the local model section of the
  // settings modal. If a local model is already driving filtering, the trial
  // pitch no longer applies — drop the notice.
  const trialNotice = container.querySelector<HTMLElement>('.ff-guest-trial-notice');
  if (trialNotice) {
    trialNotice.querySelector('.ff-local-model-cta')
      ?.addEventListener('click', () => showSettingsModal('local'));
    getStorage(['selectedModel']).then(({ selectedModel }) => {
      if ((selectedModel || '').startsWith('local:')) trialNotice.remove();
    }).catch(err => console.error('[UI] Failed to check selectedModel for trial notice:', err));
  }

  // Toggle filtered view on button click
  toggleBtn.addEventListener('click', () => {
    toggleFilteredTab(!filteredTabActive);
    updateFilteredToggleButtons();
  });

  // "Share filters" button triggers the share flow
  const shareBtn = container.querySelector<HTMLButtonElement>('.filter-pack-share-btn');
  if (shareBtn) {
    shareBtn.addEventListener('click', () => {
      shareFilterPack().catch(err => console.error('[UI] shareFilterPack failed:', err));
    });
  }

  // Pause / play: pause masks descriptions AND the AI-detection gate in the
  // background pipeline (see getSettings) and un-hides filtered posts on the
  // page; play clears the flag and re-evaluates visible posts. The .paused
  // class is applied to EVERY filter card (sidebar/bottom/mobile) by the
  // storage.onChanged listener in content/index.ts so we don't need to
  // toggle classes here.
  const pauseBtn = container.querySelector<HTMLButtonElement>('.filter-pause-btn');
  if (pauseBtn) {
    pauseBtn.addEventListener('click', asyncHandler(async () => {
      const siteId = _deps.adapter.siteId;
      const descriptions = await getDescriptions(_deps.descriptionsKey);
      await setFilteringPaused(siteId, true, currentPauseScope());
      // Un-hide everything: phrase-hidden posts (their rules are in
      // `descriptions`) and AI-detector-hidden posts (their rules are the
      // detector category labels). AI detection is engaged by filter
      // phrases, so pausing the phrases pauses it too.
      await restoreOrRefreshFilteredPosts(
        [...descriptions, ...AI_DETECTOR_CATEGORIES], 'Filtering paused');
      // Cache pollution cleanup: restoreFilteredPost re-writes overridden
      // (shouldHide=false) entries; wipe everything so play-side re-eval is
      // fresh.
      await chrome.runtime.sendMessage({ type: 'clearCache' }).catch(err =>
        console.error('[UI] clearCache after pause failed:', err));
    }));
  }
  const playBtn = container.querySelector<HTMLButtonElement>('.filter-paused-play-btn');
  if (playBtn) {
    playBtn.addEventListener('click', asyncHandler(async () => {
      const siteId = _deps.adapter.siteId;
      await setFilteringPaused(siteId, false, currentPauseScope());
      // Any evaluations that ran while paused — e.g. a phrase added mid-pause,
      // or new posts that streamed in — cached shouldHide=false because the
      // pipeline masked descriptions to []. Wipe so play-side re-eval actually
      // runs against the current phrase set instead of hitting stale "no
      // filter" verdicts.
      await chrome.runtime.sendMessage({ type: 'clearCache' }).catch(err =>
        console.error('[UI] clearCache after play failed:', err));
      _deps.reEvaluateAllPosts();
    }));
  }

  // Enter or comma key to add phrase
  input.addEventListener('keypress', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      (async () => {
        const added = await addFilterPhrase(input.value.trim());
        if (added) input.value = '';
        updatePlaceholderVisibility();
        autosizeInput();
      })().catch(err => console.error('[UI] filter phrase keypress handler failed:', err));
    }
  });

  // Handle pasting comma-separated lists
  input.addEventListener('paste', (e) => {
    const pasted = e.clipboardData!.getData('text');
    if (pasted.includes(',')) {
      e.preventDefault();
      (async () => {
        const phrases = pasted.split(',').map(s => s.trim()).filter(Boolean);
        for (const phrase of phrases) {
          await addFilterPhrase(phrase);
        }
        input.value = '';
        updatePlaceholderVisibility();
        autosizeInput();
      })().catch(err => console.error('[UI] filter phrase paste handler failed:', err));
    }
  });

  // Update visibility based on current page
  updateSidebarFilterVisibility();
}

// ==================== Bottom Filter ====================

// Persisted (bottomFilterCollapsed) so a collapsed pill stays collapsed
// across page loads.
async function loadBottomFilterExpanded(): Promise<boolean> {
  try {
    const data = await getStorage(['bottomFilterCollapsed']);
    return data.bottomFilterCollapsed !== true;
  } catch (err) {
    console.error('[UI] Failed to load bottomFilterCollapsed:', err);
    return true;
  }
}

function toggleBottomFilter(expanded: boolean) {
  bottomFilterExpanded = expanded;
  setStorage({ bottomFilterCollapsed: !expanded })
    .catch(err => console.error('[UI] Failed to save bottomFilterCollapsed:', err));

  if (bottomFilterContainer) {
    if (expanded) {
      bottomFilterContainer.classList.add('expanded');
      bottomFilterContainer.classList.remove('collapsed');
    } else {
      bottomFilterContainer.classList.remove('expanded');
      bottomFilterContainer.classList.add('collapsed');
    }
  }
}

function updateBottomFilterPosition() {
  if (!bottomFilterContainer || !bottomFilterContainer.isConnected) return;

  const primaryColumn = document.querySelector(_deps.adapter.selectors.primaryColumn);
  if (primaryColumn) {
    const style = window.getComputedStyle(primaryColumn);
    const borderLeft = parseFloat(style.borderLeftWidth) || 0;
    const borderRight = parseFloat(style.borderRightWidth) || 0;
    const rect = primaryColumn.getBoundingClientRect();

    bottomFilterContainer.style.left = (rect.left + borderLeft) + 'px';
    bottomFilterContainer.style.width = (rect.width - borderLeft - borderRight) + 'px';
  }
}

function updateBottomFilterVisibility() {
  if (!bottomFilterContainer || !bottomFilterContainer.isConnected) return;

  if (!shouldKeepFilterUI()) {
    bottomFilterContainer.remove();
    bottomFilterContainer = null;
  }
}

export function injectBottomFilterBox(): void {
  void injectBottomFilterBoxImpl();
}
async function injectBottomFilterBoxImpl() {
  if (_deps.IS_IOS) return;
  const existingInDom = document.querySelectorAll('.filter-phrases-bottom:not(.filter-phrases-leaving)').length;
  // Adopt any existing node left by a previous injection
  if (!bottomFilterContainer || !bottomFilterContainer.isConnected) {
    bottomFilterContainer = document.querySelector<HTMLElement>('.filter-phrases-bottom:not(.filter-phrases-leaving)');
  }
  if (bottomFilterContainer && bottomFilterContainer.isConnected) {
    console.log('[Bouncer] injectBottomFilterBox: adopting existing box (DOM count=', existingInDom, ')');
    bottomFilterExpanded = !bottomFilterContainer.classList.contains('collapsed');
    updateBottomFilterVisibility();
    return;
  }

  // Don't inject on non-applicable pages
  if (!shouldKeepFilterUI()) return;

  // Create the bottom filter container - just the pill itself
  const container = document.createElement('div');
  container.className = 'filter-phrases-bottom';
  bottomFilterContainer = container;

  const applyExpanded = (expanded: boolean) => {
    bottomFilterExpanded = expanded;
    container.classList.add(expanded ? 'expanded' : 'collapsed');
  };

  if (process.env.HAS_IMBUE_BACKEND === 'true' && (!isAuthenticated || guestLimitReached)) {
    const expanded = await loadBottomFilterExpanded();
    // Superseded by another injection while we awaited storage.
    if (bottomFilterContainer !== container) return;
    applyExpanded(expanded);
    bottomFilterContainer.replaceChildren(parseHTML(`
      <div class="filter-collapse-handle">
        <span class="filter-collapse-chevron"></span>
      </div>
      ${getGateHTML()}
    `));
    document.body.appendChild(bottomFilterContainer);
    updateBottomFilterPosition();
    updateBottomFilterVisibility();
    updateTheme();
    setupSignInButton(bottomFilterContainer);
    const collapseHandle = bottomFilterContainer.querySelector('.filter-collapse-handle')!;
    collapseHandle.addEventListener('click', () => {
      toggleBottomFilter(!bottomFilterExpanded);
    });
    return;
  }

  const [initialState, expanded] = await Promise.all([
    loadFilterCardInitialState(),
    loadBottomFilterExpanded(),
  ]);
  if (bottomFilterContainer !== container) return;
  applyExpanded(expanded);
  bottomFilterContainer.replaceChildren(parseHTML(`
    <div class="filter-collapse-handle">
      <span class="filter-collapse-chevron"></span>
    </div>
    ${buildFilterContainerHTML(false, {
      hasPhrases: initialState.descriptions.length > 0,
      paused: initialState.paused,
    })}
  `));
  paintInitialPhrasesList(bottomFilterContainer, initialState);

  // Append to body
  document.body.appendChild(bottomFilterContainer);

  // Position to match primary column and check visibility
  updateBottomFilterPosition();
  updateBottomFilterVisibility();
  // Update position on resize
  window.addEventListener('resize', updateBottomFilterPosition);
  // Also update position and visibility periodically (for SPA navigation that changes layout)
  const positionInterval = setInterval(() => {
    if (!bottomFilterContainer || !bottomFilterContainer.isConnected) {
      clearInterval(positionInterval);
      return;
    }
    updateBottomFilterPosition();
    updateBottomFilterVisibility();
  }, 500);

  // Apply theme and update count
  updateTheme();
  updateFilteredTabCount();

  setupFilterBoxEventHandlers(bottomFilterContainer);
  maybeRenderUpdateBanner(bottomFilterContainer).catch(err =>
    console.error('[UI] maybeRenderUpdateBanner failed (bottom):', err));

  // Toggle expand/collapse when clicking the collapse handle
  const collapseHandle = bottomFilterContainer.querySelector('.filter-collapse-handle')!;
  collapseHandle.addEventListener('click', () => {
    toggleBottomFilter(!bottomFilterExpanded);
  });
}

// ==================== Mobile Filter ====================

function updateMobileFilterVisibility() {
  if (!mobileFilterContainer || !mobileFilterContainer.isConnected) return;

  if (!shouldKeepFilterUI()) {
    mobileFilterContainer.remove();
    mobileFilterContainer = null;
  }
}

export function injectMobileFilterBox(): void {
  void injectMobileFilterBoxImpl();
}
async function injectMobileFilterBoxImpl() {
  if (_deps.IS_IOS) return;
  const existingInDom = document.querySelectorAll('.filter-phrases-mobile:not(.filter-phrases-leaving)').length;
  // Adopt any existing node left by a previous injection
  if (!mobileFilterContainer || !mobileFilterContainer.isConnected) {
    mobileFilterContainer = document.querySelector<HTMLElement>('.filter-phrases-mobile:not(.filter-phrases-leaving)');
  }
  if (mobileFilterContainer && mobileFilterContainer.isConnected) {
    console.log('[Bouncer] injectMobileFilterBox: adopting existing box (DOM count=', existingInDom, ')');
    updateMobileFilterVisibility();
    return;
  }

  // Don't inject on non-applicable pages
  if (!shouldKeepFilterUI()) return;

  // Find the navigation element
  const nav = document.querySelector(_deps.adapter.selectors.nav);
  if (!nav) return;

  // Create the mobile filter container
  mobileFilterContainer = document.createElement('div');
  mobileFilterContainer.className = 'filter-phrases-mobile';

  if (process.env.HAS_IMBUE_BACKEND === 'true' && (!isAuthenticated || guestLimitReached)) {
    mobileFilterContainer.replaceChildren(parseHTML(getGateHTML()));
    nav.parentNode!.insertBefore(mobileFilterContainer, nav);
    updateTheme();
    setupSignInButton(mobileFilterContainer);
    updateMobileFilterVisibility();
    return;
  }

  const initialState = await loadFilterCardInitialState();
  if (mobileFilterContainer.isConnected) return;
  mobileFilterContainer.replaceChildren(parseHTML(buildFilterContainerHTML(false, {
    hasPhrases: initialState.descriptions.length > 0,
    paused: initialState.paused,
  })));
  paintInitialPhrasesList(mobileFilterContainer, initialState);

  // Insert before the navigation element
  nav.parentNode!.insertBefore(mobileFilterContainer, nav);

  // Apply theme and update count
  updateTheme();
  updateFilteredTabCount();

  setupFilterBoxEventHandlers(mobileFilterContainer);
  maybeRenderUpdateBanner(mobileFilterContainer).catch(err =>
    console.error('[UI] maybeRenderUpdateBanner failed (mobile):', err));

  // Update visibility based on current page
  updateMobileFilterVisibility();
}

// ==================== Banner Filter ====================
// Used by platforms whose `filterBoxPlacement === 'banner'` (e.g. YouTube).
// Reuses the same `filterPhrasesContainer` slot as the Twitter sidebar variant
// so updateTheme(), syncFilterPhrases(), and refreshAllFilterBoxes() continue
// to find and update the active filter UI without special-casing each
// placement. The inserted node carries `.filter-phrases-banner` instead of
// `.filter-phrases-sidebar` so platform-specific CSS can style it differently.

function updateBannerFilterVisibility() {
  if (!filterPhrasesContainer || !filterPhrasesContainer.isConnected) return;
  if (!_deps.adapter.shouldProcessCurrentPage()) {
    filterPhrasesContainer.remove();
    filterPhrasesContainer = null;
    return;
  }
  // SPA navigation between two processable pages (e.g. YT home ↔ watch)
  // doesn't change `shouldProcessCurrentPage`, but `getFilterBoxAnchor`
  // can return a different parent per page (drawer on home, `#secondary`
  // on watch). When the box's current parent no longer matches the
  // adapter's chosen anchor, tear it down so `handleDOMMutation` can
  // re-inject at the right location.
  const expected = _deps.adapter.getFilterBoxAnchor?.();
  if (!expected) return;
  if (filterPhrasesContainer.parentElement !== expected.parent) {
    filterPhrasesContainer.remove();
    filterPhrasesContainer = null;
    return;
  }
  // Adapter pointed at the same parent, but YT may have inserted its own
  // widgets (e.g. the watch-page autoplay/next panel) above our box after
  // injection. Re-anchor so we stay at the top — needed for the sticky
  // positioning on the watch sidebar to land above YT's own header row.
  if (expected.insertBefore && filterPhrasesContainer !== expected.insertBefore
      && filterPhrasesContainer.previousElementSibling) {
    expected.parent.insertBefore(filterPhrasesContainer, expected.insertBefore);
  }
}

export function injectBannerFilterBox() {
  const adapter = _deps.adapter;
  if (!adapter.getFilterBoxAnchor) {
    console.warn('[Bouncer] injectBannerFilterBox: adapter has no getFilterBoxAnchor');
    return;
  }

  // Adopt any existing banner from a prior content-script injection
  if (!filterPhrasesContainer || !filterPhrasesContainer.isConnected) {
    filterPhrasesContainer = document.querySelector<HTMLElement>('.filter-phrases-banner:not(.filter-phrases-leaving)');
  }
  if (filterPhrasesContainer && filterPhrasesContainer.isConnected) {
    updateBannerFilterVisibility();
    return;
  }

  if (!adapter.shouldProcessCurrentPage()) return;

  const anchor = adapter.getFilterBoxAnchor();
  if (!anchor) return; // page chrome not ready yet — DOM observer will retry

  filterPhrasesContainer = document.createElement('div');
  filterPhrasesContainer.className = `filter-phrases-banner filter-phrases-banner--${adapter.siteId}`;

  if (process.env.HAS_IMBUE_BACKEND === 'true' && !isAuthenticated) {
    filterPhrasesContainer.replaceChildren(parseHTML(getSignInHTML()));
    anchor.parent.insertBefore(filterPhrasesContainer, anchor.insertBefore);
    updateTheme();
    setupSignInButton(filterPhrasesContainer);
    updateBannerFilterVisibility();
    return;
  }

  const showSignOut = IS_DEV_BUILD && !_deps.IS_IOS;
  filterPhrasesContainer.replaceChildren(parseHTML(buildFilterContainerHTML(showSignOut)));
  anchor.parent.insertBefore(filterPhrasesContainer, anchor.insertBefore);

  updateTheme();
  updateFilteredTabCount();

  setupFilterBoxEventHandlers(filterPhrasesContainer);
  maybeRenderUpdateBanner(filterPhrasesContainer).catch(err =>
    console.error('[UI] maybeRenderUpdateBanner failed (banner):', err));

  const signOutBtn = filterPhrasesContainer.querySelector('.filter-signout-btn');
  if (signOutBtn) {
    signOutBtn.addEventListener('click', asyncHandler(async () => {
      await chrome.runtime.sendMessage({ type: 'signOut' });
      isAuthenticated = false;
      refreshAllFilterBoxes();
    }));
  }

  updateBannerFilterVisibility();
}

// ==================== Filter Phrases ====================

export function syncFilterPhrases(): Promise<void> {
  return getDescriptions(_deps.descriptionsKey).then((descriptions) => {

    // Update desktop/tablet/mobile containers
    [filterPhrasesContainer, bottomFilterContainer, mobileFilterContainer].forEach(container => {
      if (container && container.isConnected) {
        const phrasesListContainer = container.querySelector('.filter-phrases-list');
        if (phrasesListContainer) {
          renderPhrasesInContainer(phrasesListContainer, descriptions);
        }
      }
    });

    // Update iOS overlay categories if visible
    const iosPageContainer = _deps.getIOSPageContainer();
    if (iosPageContainer && iosPageContainer.isConnected) {
      _deps.renderIOSCategories(iosPageContainer);
    }
  }).catch(err => console.error('[UI] Failed to sync filter phrases:', err));
}


// ==================== Share Filter Pack ====================

let sharingFilterPackInProgress = false;

async function shareFilterPack(): Promise<void> {
  if (sharingFilterPackInProgress) return;
  sharingFilterPackInProgress = true;
  try {
    const sharedPhrases = await getDescriptions(_deps.descriptionsKey);
    const file = await screenshotFilterCardOffscreen(
      (list) => renderPhrasesInContainer(list, sharedPhrases),
      'bouncer-filter-pack.png',
    );
    const shareCode = await encodeFilterPackCode({ phrases: sharedPhrases });
    await openComposerWithImage(file, shareCode);
  } catch (err) {
    console.error('[Bouncer] shareFilterPack error:', err);
  } finally {
    sharingFilterPackInProgress = false;
  }
}

// Build a throwaway off-screen .filter-phrases-container, hand its phrase list
// to the caller to fill in, rasterize it via html-to-image, and tear it down.
// Every "capture the filter card" path in the extension (share-filters
// desktop, share-filters iOS, bounce-quote) routes through here so screenshots
// are independent of viewport width and never flicker the live UI.
//
// The wrapper deliberately doesn't use .filter-phrases-sidebar/-bottom/-mobile
// — those classes are hidden under body.ff-ios and pull in layout-specific
// overrides we don't want for the canonical capture. Layout-class-scoped CSS
// (like the font-family rule at the top of content.css) won't apply either,
// so the system font stack is inlined here.
export async function screenshotFilterCardOffscreen(
  populate: (list: HTMLElement) => void,
  fileName: string,
): Promise<File> {
  const theme = _deps.adapter.getThemeMode();
  const wrapper = document.createElement('div');
  wrapper.className = `${theme}-mode`;
  wrapper.style.position = 'fixed';
  wrapper.style.left = '-10000px';
  wrapper.style.top = '0';
  // 320px clipped the right-aligned "Settings" button at the desktop card's
  // gap+padding budget. 380px gives the actions row enough horizontal space
  // for "View filtered (N)" + "Filter packs" + "Settings" without overflow.
  wrapper.style.width = '380px';
  wrapper.style.zIndex = '-1';
  wrapper.style.pointerEvents = 'none';
  wrapper.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
  wrapper.replaceChildren(parseHTML(buildFilterContainerHTML(false)));

  // Strip elements that don't belong in a shared screenshot:
  //   - .filter-ai-indicator: personal state, not part of the pack identity.
  //   - share/settings/pause icons: local chrome.
  //   - .filter-placeholder-cycle: the cycling "negativity / ragebait / ..."
  //     prompt would otherwise be baked into the image at whatever frame the
  //     animation happens to be on. Keep the surrounding "and ___" input
  //     itself so the card still reads like the live UI.
  wrapper.querySelectorAll('.filter-ai-indicator').forEach(el => el.remove());
  wrapper.querySelector('.filter-pack-share-btn')?.remove();
  wrapper.querySelector('.filter-settings-btn')?.remove();
  wrapper.querySelector('.filter-pause-btn')?.remove();
  wrapper.querySelector('.filter-paused-overlay')?.remove();
  wrapper.querySelector('.filter-placeholder-cycle')?.remove();

  const list = wrapper.querySelector<HTMLElement>('.filter-phrases-list');
  if (list) populate(list);

  document.body.appendChild(wrapper);
  try {
    const box = wrapper.querySelector<HTMLElement>('.filter-phrases-container');
    if (!box) throw new Error('Off-screen filter container missing');
    box.classList.add('ff-capture');
    const blob = await toBlob(box, {
      pixelRatio: Math.max(window.devicePixelRatio || 1, 3),
      cacheBust: true,
    });
    if (!blob) throw new Error('html-to-image returned null');
    return new File([blob], fileName, { type: 'image/png' });
  } finally {
    wrapper.remove();
  }
}

// iOS variant: there's no visible filter card on x.com when the iOS app's
// native sheet is the user's filter UI. We render an off-screen replica of
// the desktop card, screenshot it, and feed it into the same composer-paste
// flow the desktop share-filter-pack button uses. The screenshot needs to look
// like what a desktop user would share, so we reuse buildFilterContainerHTML
// + the renderPhrasesInContainer pill rendering.
export async function shareFilterPackForIOS(): Promise<void> {
  if (sharingFilterPackInProgress) return;
  sharingFilterPackInProgress = true;
  try {
    await runShareFilterPackForIOS();
  } finally {
    sharingFilterPackInProgress = false;
  }
}

async function runShareFilterPackForIOS(): Promise<void> {
  const phrases = await getDescriptions(_deps.descriptionsKey);
  if (phrases.length === 0) throw new Error('No phrases to share');
  const file = await screenshotFilterCardOffscreen(
    (list) => renderPhrasesInContainer(list, phrases),
    'bouncer-filter-pack.png',
  );
  const shareCode = await encodeFilterPackCode({ phrases });
  await openComposerOnMobile(file, shareCode);
}

// Mobile X (iPhone WebView UA) renders the composer as a real <textarea>
// instead of the desktop DraftJS contenteditable, with no [role="dialog"]
// wrapper. Synthetic ClipboardEvents that work on the desktop composer don't
// update the textarea's React-tracked value, and the textarea won't accept
// pasted images at all. Set the value through the prototype's native setter
// (so React's value tracker sees the change) and attach the screenshot via
// the composer's hidden file input.
async function openComposerOnMobile(file: File, shareCode: string, packName?: string): Promise<void> {
  const composeLink = document.querySelector<HTMLElement>('a[href="/compose/post"]');
  if (!composeLink) throw new Error('Compose link not found on page');
  composeLink.click();

  const textbox = await waitForComposerTextbox<HTMLTextAreaElement>(
    'textarea[data-testid="tweetTextarea_0"]', 5000);
  if (!(textbox instanceof HTMLTextAreaElement)) throw new Error('Compose textarea did not appear');

  // Image first: posting media after text on mobile X sometimes scrolls the
  // textarea on insertion, which can blur input focus mid-flow.
  await attachImageToMobileComposer(file);

  textbox.focus();
  const captionLead = packName ? namedShareTweetText(packName) : SHARE_TWEET_TEXT;
  const captionWithCode = `${captionLead}\n\n${buildFilterPackShareUrl(shareCode)}`;
  setReactTextareaValue(textbox, captionWithCode);
  textbox.dispatchEvent(new Event('input', { bubbles: true }));
}

// X's new web app (x-web, <html data-app-version>) has no data-testid hooks:
// its composer — the Post modal and the quote composer alike — is a plain
// <textarea> inside a [role="dialog"], with the media <input type="file"> in
// the same dialog. `legacySelector` is used unchanged on the legacy app.

export function waitForComposerTextbox<T extends HTMLElement>(legacySelector: string, timeoutMs: number): Promise<T | null> {
  return waitForElement<T>(isXWebApp() ? '[role="dialog"] textarea' : legacySelector, timeoutMs);
}

// Update a React-controlled textarea's value via its prototype's native
// setter so React's value tracker registers the change. Direct assignment
// to .value is silently overwritten on the next render.
export function setReactTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const desc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  if (desc?.set) {
    desc.set.call(el, value);
  } else {
    el.value = value;
  }
}

// Mobile X exposes a hidden <input type="file"> that the media button proxies
// through. Setting `.files` via DataTransfer + dispatching change is the same
// path that native picker → upload flow takes.
export async function attachImageToMobileComposer(file: File): Promise<void> {
  // On x-web the inline Home composer has its own file input earlier in the
  // DOM; scope to the composer dialog so the image lands in the right draft.
  const fileInput = await waitForElement<HTMLInputElement>(
    isXWebApp()
      ? '[role="dialog"] input[type="file"][accept*="image"]'
      : 'input[type="file"][data-testid="fileInput"], input[type="file"][accept*="image"]',
    3000
  );
  if (!fileInput) {
    console.warn('[Bouncer] Mobile composer file input not found — text-only share');
    return;
  }
  const dt = new DataTransfer();
  dt.items.add(file);
  fileInput.files = dt.files;
  fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  // Give X's media-attach pipeline a tick to ingest the file before we move on
  // to setting the textarea value, which can otherwise race with the upload
  // taking focus.
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

// Open the X composer and drop the image into it via a synthetic paste event
// on the composer's contenteditable. X's DraftJS composer runs its paste handler
// on any ClipboardEvent whose clipboardData carries a File, which is the same
// code path as a real Cmd-V of an image — so we just drive that path directly
// instead of fighting with React-controlled <input type="file"> semantics.
const SHARE_TWEET_TEXT = 'I use Bouncer to remove this from my feed.';

// Per-pack share caption. The pack name rides inside the share code (method
// 0x02), so the recipient's import button can create a pack with the same
// name; keeping the name in the visible caption too is purely for humans.
// Reads like a tweet someone would actually post showing off their setup —
// the pack name slots in as the topic being filtered, which works for both
// audiences: Bouncer users hear "filter pack" and know they can import, non-
// users see what the pack is for from the wording itself.
function namedShareTweetText(name: string): string {
  return `I made a Bouncer filter pack that removes ${name} from my feed.`;
}

async function openComposerWithImage(file: File, shareCode: string, packName?: string): Promise<void> {
  // Click the sidebar Post link the same way a user would — this triggers X's
  // React Router to open the composer as a modal overlay.
  const composeLink = document.querySelector<HTMLElement>('a[href="/compose/post"]');
  if (!composeLink) throw new Error('Compose link not found on page');
  composeLink.click();

  // Scope to the modal dialog — on /home there's also an inline "What's
  // happening?" composer with the same tweetTextarea_0 testid earlier in the
  // DOM, which would otherwise win the querySelector race and steal the paste.
  const textbox = await waitForComposerTextbox<HTMLElement>('[role="dialog"] [data-testid="tweetTextarea_0"]', 5000);
  if (!textbox) throw new Error('Compose textbox did not appear');

  const captionLead = packName ? namedShareTweetText(packName) : SHARE_TWEET_TEXT;
  if (textbox instanceof HTMLTextAreaElement) {
    // x-web: a plain textarea, filled like mobile X's (see openComposerOnMobile).
    await attachImageToMobileComposer(file);
    textbox.focus();
    setReactTextareaValue(textbox, `${captionLead}\n\n${buildFilterPackShareUrl(shareCode)}`);
    textbox.dispatchEvent(new Event('input', { bubbles: true }));
    return;
  }

  textbox.focus();

  // Paste image first, then text — DraftJS' paste handler is more reliable
  // with one data type at a time than with a combined file + text/plain
  // payload, which some builds only read one of.
  const imageDt = new DataTransfer();
  imageDt.items.add(file);
  textbox.dispatchEvent(new ClipboardEvent('paste', {
    clipboardData: imageDt,
    bubbles: true,
    cancelable: true,
  }));

  // Let DraftJS finish ingesting the image before the text paste — mixing the
  // two synchronously can make the text land inside the media-attach flow.
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

  textbox.focus();
  const shareUrl = buildFilterPackShareUrl(shareCode);
  const captionWithCode = `${captionLead}\n\n${shareUrl}`;
  const textDt = new DataTransfer();
  textDt.setData('text/plain', captionWithCode);
  textbox.dispatchEvent(new ClipboardEvent('paste', {
    clipboardData: textDt,
    bubbles: true,
    cancelable: true,
  }));
}

export function waitForElement<T extends Element>(selector: string, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const existing = document.querySelector<T>(selector);
    if (existing) { resolve(existing); return; }
    const observer = new MutationObserver(() => {
      const el = document.querySelector<T>(selector);
      if (el) {
        observer.disconnect();
        clearTimeout(timer);
        resolve(el);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const timer = setTimeout(() => {
      observer.disconnect();
      resolve(null);
    }, timeoutMs);
  });
}

// ==================== Import Shared Filter Packs ====================

// Tracks tweetText elements we've already swapped a button into so MutationObservers
// don't re-wrap on every React re-render. WeakMap auto-cleans when the tweet element
// leaves the DOM (recycled by Twitter's virtualizer).
const processedImportElements = new WeakSet<HTMLElement>();

// Scan a tweet's text for an imbue.com filter-pack share URL and, if found,
// replace the link (and its leading sentence) with a compact "Import filter
// pack" button. No-op if the tweet has no link or we've already handled it.
export function processImportCodeInPost(article: HTMLElement): void {
  // The Twitter adapter's text selector covers both X web apps.
  const textSelector = _deps.adapter.siteId === 'twitter'
    ? _deps.adapter.selectors.textContent
    : '[data-testid="tweetText"]';
  const tweetTextEls = article.querySelectorAll<HTMLElement>(textSelector);
  for (const tweetText of tweetTextEls) {
    if (processedImportElements.has(tweetText)) continue;
    const found = findFirstImportLink(tweetText);
    if (!found) {
      // No link in the visible text, but the sentence's opening words might
      // still be visible before a "Show more" truncation — if so, click it so
      // the full tweet (with the link) lands in the DOM and the next observer
      // pass picks it up. We don't mark processedImportElements here, on
      // purpose, so re-scanning works after X re-renders the expanded text.
      maybeExpandForImportCode(article, tweetText);
      continue;
    }
    processedImportElements.add(tweetText);
    // Decode async; if decoding fails we leave the original text alone.
    decodeFilterPackCode(found.code).then((pack) => {
      if (!pack) return;
      if (!tweetText.isConnected || !found.link.isConnected) return;
      swapImportSentenceForButton(found.link, pack);
    }).catch((err) => console.error('[Bouncer] decodeFilterPackCode failed:', err));
  }
}

// Detect a filter-pack share via the share URL/code itself, not via the
// caption prose. When X truncates the tweet ("Show more") the URL's <a> tag
// isn't in the DOM yet — but the URL string is usually visible in the
// truncated text as plain characters, so a substring scan for the imbue.com
// landing path or the `bncr2_` code prefix is enough to decide whether to
// expand. The URL base alone is distinctive (only Bouncer share tweets
// contain it); we also check the code prefix in case the truncation cut
// before the URL but after the fragment marker is shown.
const IMPORT_DETECTION_SUBSTRINGS: readonly string[] = [
  FILTER_PACK_SHARE_URL_BASE,
  FILTER_PACK_CODE_PREFIX,
];

function maybeExpandForImportCode(article: HTMLElement, tweetText: HTMLElement): void {
  const visible = tweetText.textContent || '';
  if (!IMPORT_DETECTION_SUBSTRINGS.some(s => visible.includes(s))) return;
  const showMore = article.querySelector<HTMLElement>('[data-testid="tweet-text-show-more-link"]');
  if (!showMore) return;
  // One-shot per article — don't re-click if the first expansion already
  // happened (even if the re-rendered DOM somehow still includes a "Show more").
  if (article.dataset.bouncerExpandedForImport) return;
  article.dataset.bouncerExpandedForImport = '1';
  showMore.click();

  // X expands the tweet by mutating text nodes inside the existing tweetText
  // element. Our page-level MutationObserver filters to ELEMENT_NODE additions
  // so it misses those, which is why the button didn't appear after the first
  // click. Poll the article for a short window and re-run the transform until
  // the import button lands (or we time out if the expansion never happens —
  // e.g. X navigated to the status page instead).
  let attempts = 0;
  const tick = () => {
    if (++attempts > 30) return; // ~3s at 100ms per tick
    if (!article.isConnected) return;
    if (article.querySelector('.bouncer-import-btn')) return;
    processImportCodeInPost(article);
    setTimeout(tick, 100);
  };
  setTimeout(tick, 50);
}

// Scan <a> elements within `root` for an imbue.com filter-pack share URL.
// Twitter splits the rendered URL across plain text and aria-hidden spans, but
// `innerText` reads them all back as a single string (with stray newlines from
// the inline-block layout that we strip before matching).
function findFirstImportLink(
  root: HTMLElement,
): { code: string; link: HTMLAnchorElement } | null {
  const links = root.querySelectorAll<HTMLAnchorElement>('a');
  for (const link of links) {
    const text = (link.innerText || '').replace(/\n/g, '');
    const m = FILTER_PACK_SHARE_URL_REGEX.exec(text);
    if (m) return { code: m[1], link };
  }
  return null;
}

// Replace the share <a> with the Import button and trim surrounding whitespace
// / <br>s so the button doesn't float on its own line with a visually empty
// gap above. The tweet's preceding prose stays untouched.
function swapImportSentenceForButton(
  link: HTMLAnchorElement,
  pack: SharedFilterPack,
): void {
  const parent = link.parentNode;
  if (!parent) return;

  const btn = buildImportButton(pack);
  parent.replaceChild(btn, link);

  // Clean up leading whitespace / <br>s immediately before the button.
  let prev = btn.previousSibling;
  while (prev) {
    if (prev.nodeType === Node.ELEMENT_NODE && (prev as HTMLElement).tagName === 'BR') {
      const toRemove = prev;
      prev = prev.previousSibling;
      toRemove.parentNode?.removeChild(toRemove);
      continue;
    }
    if (prev.nodeType === Node.TEXT_NODE) {
      const t = prev as Text;
      const trimmed = t.data.replace(/\s+$/, '');
      if (trimmed.length < t.data.length) t.data = trimmed;
      if (t.data.length === 0) {
        const toRemove = t;
        prev = t.previousSibling;
        toRemove.parentNode?.removeChild(toRemove);
        continue;
      }
    }
    break;
  }
}

function buildImportButton(pack: SharedFilterPack): HTMLElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'bouncer-import-btn';
  const phraseCount = pack.phrases.length;
  // Named packs render with the pack name in the primary label so recipients
  // know what they're importing; unnamed (legacy) codes keep the old wording.
  const label = pack.name
    ? `Import "${escapeHtml(pack.name)}"`
    : 'Import filter pack';
  btn.setAttribute('aria-label', pack.name ? `Import filter pack "${pack.name}"` : 'Import filter pack');
  btn.replaceChildren(parseHTML(`<span>${label}</span><span class="bouncer-import-btn-meta">${phraseCount} ${phraseCount === 1 ? 'phrase' : 'phrases'}</span>`));
  const runImport = () => confirmAndImportPack(pack.phrases);
  btn.addEventListener('click', (e) => {
    // Stop the click from falling through to the tweet's own click handler
    // (which would navigate into the tweet's permalink page).
    e.stopPropagation();
    e.preventDefault();
    const article = btn.closest<HTMLElement>('article');
    if (_deps.IS_IOS) {
      // The native FAB lives outside the WebView, so the desktop "fly the
      // tweet image into the on-page Bouncer box" choreography doesn't
      // translate. ios.ts owns the iOS-specific genie animation; we just
      // hand it the article + the import callback.
      runIOSImportAnimation(article, runImport).catch((err) =>
        console.error('[Bouncer] import failed:', err),
      );
    } else {
      flyScreenshotAndImport(article, pack).catch((err) =>
        console.error('[Bouncer] import failed:', err),
      );
    }
  });
  return btn;
}

// Three Bouncer layout variants live in the DOM at all times — sidebar (wide),
// bottom (medium), mobile (narrow) — and media queries display:none all but
// one. Returns the variant that's currently rendered so the import-flight
// animation lands on a real, on-screen box. checkVisibility() rather than
// offsetParent: offsetParent is also null for position:fixed elements, which
// misread the bottom pill (position: fixed) as hidden and silently skipped
// the animation at medium window widths.
export function pickVisibleBouncerLayout(): HTMLElement | null {
  const layouts = document.querySelectorAll<HTMLElement>(
    '.filter-phrases-sidebar, .filter-phrases-bottom, .filter-phrases-mobile, .filter-phrases-banner',
  );
  for (const layout of layouts) {
    // Older Safari (<17.4) lacks checkVisibility — fall back to the
    // offsetParent test there (its known fixed-position blind spot included).
    const visible = typeof layout.checkVisibility === 'function'
      ? layout.checkVisibility()
      : layout.offsetParent !== null;
    if (visible) return layout;
  }
  return null;
}

// The element a "fly into Bouncer" animation should land on. Three layout
// variants live in the DOM simultaneously (sidebar, bottom, mobile); media
// queries display:none all but the active one, so pick the visible variant —
// querySelectorAll('.filter-phrases-container') would return the first in
// document order, which is often a hidden one with a zero-size rect. Within
// it, use the container when it has real dimensions; otherwise the layout
// pill (.filter-phrases-bottom collapses its inner container to max-height:
// 0, but the outer pill is still on screen and is what the user perceives as
// "the Bouncer UI").
function pickBouncerFlightTarget(): HTMLElement | null {
  const visibleLayout = pickVisibleBouncerLayout();
  const container = visibleLayout?.querySelector<HTMLElement>('.filter-phrases-container') ?? null;
  const rect = container?.getBoundingClientRect();
  const useContainer = container && rect && rect.height >= 24 && rect.width >= 24;
  return useContainer ? container : visibleLayout;
}

// Brief pulse on a flight's destination so the eye lands on the Bouncer box.
function pulseLandingTarget(destEl: HTMLElement): void {
  destEl.classList.add('bouncer-import-landing');
  setTimeout(() => destEl.classList.remove('bouncer-import-landing'), 700);
}

// Animate the tweet's screenshot image flying into the user's Bouncer box,
// then run the actual import. The flight takes ~700ms; we kick the storage
// writes off in parallel so the new phrases land in the box right as the
// flier dissolves into it. Falls back to a plain import (no animation) if we
// can't find either the source image or the destination box.
async function flyScreenshotAndImport(
  article: HTMLElement | null,
  pack: SharedFilterPack,
): Promise<void> {
  const phrases = pack.phrases;
  const runImport = () => confirmAndImportPack(phrases);
  console.log('[Bouncer/import-anim] click', { hasArticle: !!article, phraseCount: phrases.length, named: !!pack.name });

  const destEl = pickBouncerFlightTarget();

  const tweetPhotoImg = article?.querySelector<HTMLImageElement>('[data-testid="tweetPhoto"] img') ?? null;
  const twimgImg = article?.querySelector<HTMLImageElement>('img[src*="pbs.twimg.com/media"]') ?? null;
  const tweetImg = tweetPhotoImg ?? twimgImg;

  console.log('[Bouncer/import-anim] lookups', {
    destClass: destEl?.className,
    tweetPhotoImgFound: !!tweetPhotoImg,
    twimgImgFound: !!twimgImg,
    tweetImgSrc: tweetImg?.src,
    articleImgCount: article?.querySelectorAll('img').length,
  });

  if (!destEl || !tweetImg) {
    console.log('[Bouncer/import-anim] bailing — falling back to plain import', {
      reason: !destEl ? 'no visible Bouncer layout on screen' : 'no tweet image found in article',
    });
    await runImport();
    return;
  }

  const sourceRect = tweetImg.getBoundingClientRect();
  const destRect = destEl.getBoundingClientRect();
  console.log('[Bouncer/import-anim] rects', {
    source: { x: sourceRect.left, y: sourceRect.top, w: sourceRect.width, h: sourceRect.height },
    dest: { x: destRect.left, y: destRect.top, w: destRect.width, h: destRect.height },
  });

  if (sourceRect.width < 4 || destRect.width < 4) {
    console.log('[Bouncer/import-anim] bailing — degenerate rect', {
      sourceWidth: sourceRect.width,
      destWidth: destRect.width,
    });
    await runImport();
    return;
  }
  console.log('[Bouncer/import-anim] starting flight');

  const flier = document.createElement('div');
  flier.className = 'bouncer-import-flier';
  Object.assign(flier.style, {
    position: 'fixed',
    left: `${sourceRect.left}px`,
    top: `${sourceRect.top}px`,
    width: `${sourceRect.width}px`,
    height: `${sourceRect.height}px`,
    zIndex: '2147483646',
    pointerEvents: 'none',
    transformOrigin: 'top left',
    willChange: 'transform, opacity',
    borderRadius: '14px',
    overflow: 'hidden',
    boxShadow: '0 16px 48px rgba(0, 0, 0, 0.45)',
  } satisfies Partial<CSSStyleDeclaration>);

  const imgClone = document.createElement('img');
  imgClone.src = tweetImg.src;
  imgClone.alt = '';
  imgClone.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';
  flier.appendChild(imgClone);
  document.body.appendChild(flier);

  // Hide the source image during the flight so the screenshot doesn't appear
  // to be in two places at once.
  const originalSourceVis = tweetImg.style.visibility;
  tweetImg.style.visibility = 'hidden';

  const dx = destRect.left - sourceRect.left;
  const dy = destRect.top - sourceRect.top;
  const sx = destRect.width / sourceRect.width;
  const sy = destRect.height / sourceRect.height;

  // Run the storage writes alongside the animation so the new phrases appear
  // in the destination box right as the flier reaches it. Errors during the
  // import are surfaced by the outer catch via the click handler.
  const importPromise = runImport();

  const flightMs = 900;
  // Fly the full distance to the destination so the flier visibly lands on
  // the Bouncer box rather than petering out mid-flight. The final keyframe
  // fades opacity to 0 + blur so it dissolves into the box on contact.
  const travel = 1.0;
  const endDx = dx * travel;
  const endDy = dy * travel;
  const endSx = 1 + (sx - 1) * travel;
  const endSy = 1 + (sy - 1) * travel;
  const animation = flier.animate(
    [
      { transform: 'translate(0, 0) scale(1, 1)', opacity: 1, filter: 'blur(0px)' },
      // Mid-flight: lift slightly off the original path with a soft bloom so
      // the eye reads it as movement rather than a linear lerp.
      { transform: `translate(${endDx * 0.5}px, ${endDy * 0.5 - Math.min(40, Math.abs(endDy) * 0.2)}px) scale(${(1 + endSx) / 2}, ${(1 + endSy) / 2})`, opacity: 0.95, filter: 'blur(0px)', offset: 0.55 },
      { transform: `translate(${endDx}px, ${endDy}px) scale(${endSx}, ${endSy})`, opacity: 0, filter: 'blur(2px)' },
    ],
    { duration: flightMs, easing: 'cubic-bezier(0.22, 0.61, 0.36, 1)', fill: 'forwards' },
  );

  try {
    await animation.finished;
  } catch {
    // Animation can be canceled if the page navigates mid-flight — fall through
    // and ensure cleanup still runs.
  }
  flier.remove();
  tweetImg.style.visibility = originalSourceVis;

  // The user's eye should land where the new pack just appeared.
  pulseLandingTarget(destEl);

  // Make sure storage writes are surfaced before we return so callers see real
  // failures and not a silently-completed flight.
  await importPromise;
}

async function confirmAndImportPack(phrases: string[]): Promise<void> {
  const existing = await getDescriptions(_deps.descriptionsKey);
  const newPhrases = phrases.filter(p => !existing.includes(p));
  if (newPhrases.length === 0) return;
  const next = [...existing, ...newPhrases];
  await setDescriptions(_deps.descriptionsKey, next);
  void syncFilterPhrases();
  // Push the new phrase list to the native iOS filter sheet — without this the
  // native @Published phrases array stays at its pre-import snapshot until the
  // user opens & closes the sheet.
  if (_deps.IS_IOS) _deps.updateIOSFilteredCount();
  // The descriptions storage listener in content/index.ts re-evaluates.
}

function renderPhrasesInContainer(container: Element, descriptions: string[]) {
  container.replaceChildren();
  const len = descriptions.length;
  descriptions.forEach(desc => {
    // Phrase + trailing comma share one wrapper so they land in the header's
    // flex layout as a single item — a bare comma span would be its own flex
    // item and could wrap onto a new line by itself.
    const item = document.createElement('span');
    item.className = 'filter-phrase-item';

    const phrase = document.createElement('span');
    phrase.className = 'filter-phrase-inline';
    phrase.textContent = desc;
    phrase.title = 'Click to remove';
    phrase.addEventListener('click', asyncHandler(() => removeFilterPhrase(desc)));
    item.appendChild(phrase);

    // Comma after every phrase, including an Oxford comma on the last one
    // before "and" (which lives in the wrapper element).
    if (len > 1) {
      const separator = document.createElement('span');
      separator.className = 'filter-phrase-separator';
      separator.textContent = ', ';
      item.appendChild(separator);
    }
    container.appendChild(item);
  });

  // Hide placeholder when there are any phrases
  const placeholderCycle = container.parentElement?.querySelector('.filter-placeholder-cycle');
  if (placeholderCycle) {
    placeholderCycle.classList.toggle('hidden', len > 0);
  }

  // Share Filters has nothing to share with zero phrases — disable it.
  const shareBtn = container.closest('.filter-phrases-container')
    ?.querySelector<HTMLButtonElement>('.filter-pack-share-btn');
  if (shareBtn) shareBtn.disabled = len === 0;
}

const MAX_CATEGORIES_LENGTH = 1000;

export async function addFilterPhrase(text: string) {
  console.log('[Bouncer] addFilterPhrase called with:', text);
  if (!text) return false;

  try {
    const descriptions = await getDescriptions(_deps.descriptionsKey);
    console.log('[Bouncer] Current descriptions:', descriptions);

    if (descriptions.includes(text)) { console.log('[Bouncer] Already exists'); return false; }

    // Check total character length with the new phrase
    const totalLength = [...descriptions, text].reduce((sum, d) => sum + d.length, 0);
    if (totalLength > MAX_CATEGORIES_LENGTH) {
      showCategoryLimitWarning();
      return false;
    }

    const next = [...descriptions, text];
    console.log('[Bouncer] Saving descriptions:', next);
    await setDescriptions(_deps.descriptionsKey, next);
    console.log('[Bouncer] addFilterPhrase complete');
    void syncFilterPhrases();
    // No sweep here: the descriptions storage listener in content/index.ts
    // re-evaluates for every add source (this box, the popup, other tabs,
    // native sheets), so sweeping here too would classify every post twice.
    return true;
  } catch (err) {
    console.error('[Bouncer] addFilterPhrase error:', err);
    return false;
  }
}

// Undo everything hidePost left on a post's DOM: the container-level hide and
// the fade-out residue on the article itself (opacity:0 would otherwise leave
// a "restored" post invisible). Also forgets the article so a later rule
// change re-evaluates it.
function unhidePostDom(container: HTMLElement, article: HTMLElement) {
  container.style.display = '';
  container.style.visibility = '';
  delete container.dataset.filteredByExtension;
  article.style.opacity = '';
  article.style.transition = '';
  _deps.processedPosts.delete(article);
  markPostVerified(article);
}

// Mirror the Restore-button effects on the filtered list, the article in the
// feed, and the background cache. Used by the Restore button (which also
// sends false-positive feedback) and by removeFilterPhrase's auto-restore
// path (which doesn't, since the AI wasn't wrong — the rule changed).
function restoreFilteredPost(fp: FilteredPost, overrideReasoning: string) {
  const postContent = fp.post;
  const key = postContent.postUrl || fp.evaluationText.substring(0, 200);
  const idx = filteredPosts.findIndex(p => (p.post.postUrl || p.evaluationText.substring(0, 200)) === key);
  if (idx !== -1) filteredPosts.splice(idx, 1);
  filteredPostKeys.delete(key);

  for (const article of _deps.findPosts()) {
    const postUrl = _deps.adapter.getPostUrl(article);
    if (postUrl && postContent.postUrl && postUrl.includes(postContent.postUrl)) {
      unhidePostDom(_deps.adapter.getPostContainer(article), article);
      break;
    }
  }

  chrome.runtime.sendMessage({
    type: 'overrideCacheEntry',
    post: fp.evaluationText,
    imageUrls: postContent.imageUrls || [],
    shouldHide: false,
    reasoning: overrideReasoning,
  }).catch(err => console.error('[Bouncer] Override cache error:', err));
}

export async function removeFilterPhrase(phrase: string) {
  const descriptions = await getDescriptions(_deps.descriptionsKey);
  if (!descriptions.includes(phrase)) {
    void syncFilterPhrases();
    return;
  }

  await setDescriptions(_deps.descriptionsKey, descriptions.filter((d: string) => d !== phrase));
  await syncFilterPhrases();

  // Restoring the posts hidden under the removed rule happens in the
  // descriptions_* storage listener (content/index.ts), which fires for every
  // edit source — this chip click, the desktop popup, the iOS sheet, or
  // another tab. Running the restore here too would race that listener over
  // the same filteredPosts entries.
}

// Decide what to do with each previously-filtered post when one or more rules
// are removed from the active filter set. Fast-paths posts whose stored
// matches fully determine the outcome (local table_yesno evaluated every
// category in one shot, so we already know which other rules still fire) and
// only calls back into the pipeline for posts classified by an incomplete
// classifier (API filter — only the single best match was reported).
// Shared by phrase removal and pack deactivation.
export async function restoreOrRefreshFilteredPosts(
  removedPhrases: string[],
  restoreReason: string,
): Promise<void> {
  const removedLc = new Set(removedPhrases.map(p => p.toLowerCase()));
  // Snapshot before mutation — restoreFilteredPost splices entries out of
  // filteredPosts as it goes, which would skip indices on a live iteration.
  const snapshot = filteredPosts.slice();

  for (const fp of snapshot) {
    const decision = decideFilterRemoval(fp.matches, fp.category, removedLc);
    if (decision.kind === 'unaffected') continue;

    try {
      // Drop the stale cache entry whether we re-evaluate or not — the cached
      // verdict reflects the old rule list and would re-hide the post under a
      // since-removed rule on the next encounter.
      await chrome.runtime.sendMessage({
        type: 'clearSinglePost',
        post: fp.evaluationText,
        imageUrls: fp.post.imageUrls || [],
      });

      if (decision.kind === 'restore') {
        restoreFilteredPost(fp, restoreReason);
        continue;
      }

      if (decision.kind === 'refresh') {
        fp.matches = decision.remaining;
        fp.category = decision.remaining.join(', ');
        fp.reasoning = `Still matches: ${decision.remaining.join(', ')}`;
        continue;
      }

      // 'reevaluate' — incomplete classifier; ask the pipeline to score the
      // post against the smaller rule list.
      const evaluationId = crypto.randomUUID();
      const response: PipelineResponse = await chrome.runtime.sendMessage({
        type: 'evaluatePost',
        evaluationId,
        post: fp.evaluationText,
        rawText: fp.post.text,
        imageUrls: fp.post.imageUrls || [],
        postUrl: fp.post.postUrl || null,
        siteId: _deps.adapter.siteId,
      });

      if (!response || 'retry' in response || 'error' in response) continue;

      if (!response.shouldHide) {
        restoreFilteredPost(fp, restoreReason);
      } else {
        fp.reasoning = response.reasoning;
        fp.category = response.category ?? null;
        fp.matches = response.matches ?? null;
        fp.rawResponse = response.rawResponse ?? '';
      }
    } catch (err) {
      console.error('[Bouncer] re-evaluate after filter removal failed:', err);
    }
  }

  updateFilteredTabCount();
  if (filteredTabActive && filteredViewContainer) {
    const content = filteredViewContainer.querySelector('.filtered-modal-content');
    if (content) renderFilteredPostsView(content);
  }
}

// Turning the "filter replies" setting off restores every reply hidden on the
// current permalink page. The filter rules themselves didn't change, so unlike
// restoreOrRefreshFilteredPosts this must leave the background verdict cache
// alone — those verdicts are still valid, and toggling the setting back on
// relies on them to re-hide the same replies. Only on-page replies are
// touched: the main post and home-timeline filtering are unaffected by the
// setting.
export function restoreFilteredRepliesOnPage() {
  document.querySelectorAll<HTMLElement>('[data-filtered-by-extension="true"]').forEach(cell => {
    const article = cell.matches(_deps.adapter.selectors.post)
      ? cell
      : cell.querySelector<HTMLElement>(_deps.adapter.selectors.post);
    if (!article || _deps.adapter.isMainPost(article)) return;

    const postUrl = _deps.adapter.getPostUrl(article);
    unhidePostDom(cell, article);

    // Drop the matching entry so "View filtered" no longer lists a post
    // that's visible in the thread again.
    if (postUrl) {
      const idx = filteredPosts.findIndex(p => p.post.postUrl && postUrl.includes(p.post.postUrl));
      if (idx !== -1) {
        const [fp] = filteredPosts.splice(idx, 1);
        filteredPostKeys.delete(fp.post.postUrl || fp.evaluationText.substring(0, 200));
      }
    }
  });

  updateFilteredTabCount();
  if (filteredTabActive && filteredViewContainer) {
    const content = filteredViewContainer.querySelector('.filtered-modal-content');
    if (content) renderFilteredPostsView(content);
  }
}

// ==================== Settings Modal ====================

// `section: 'local'` deep-links to the local model setup: the popup sees the
// #local hash and preselects the Local radio so its download section is
// immediately visible (extension mode only — the iOS in-app path has no
// guest trial and never passes a section).
export function showSettingsModal(section?: 'local') {
  // Remove existing modal if any
  if (settingsModal && settingsModal.isConnected) {
    settingsModal.remove();
  }

  // Create modal overlay
  settingsModal = document.createElement('div');
  settingsModal.className = 'settings-modal-overlay';

  // Declare iframe outside branches so message handler can access it
  let iframe: HTMLIFrameElement | undefined;

  // In-app mode (WKWebView): inject popup directly into DOM
  if (chrome._polyfilled && window.__feedfilterPopup) {
    const popup = window.__feedfilterPopup;

    // Inject popup CSS once (rewrite body.X-mode selectors to target container div)
    if (!document.getElementById('ff-popup-styles')) {
      const style = document.createElement('style');
      style.id = 'ff-popup-styles';
      style.textContent = popup.css
        .replace(/body\.dark-mode/g, '.settings-modal-iframe.dark-mode')
        .replace(/body\.dim-mode/g, '.settings-modal-iframe.dim-mode')
        .replace(/body\.light-mode/g, '.settings-modal-iframe.light-mode')
        .replace(/body\.modal-mode/g, '.settings-modal-iframe');
      document.head.appendChild(style);
    }

    // Create container with popup HTML
    const container = document.createElement('div');
    container.className = 'settings-modal-iframe';
    container.replaceChildren(parseHTML(popup.html));
    container.style.overflow = 'auto';
    // Don't chain scroll into the page behind the modal at the ends.
    container.style.overscrollBehavior = 'contain';

    // Show close button (modal mode)
    const closeBtnEl = container.querySelector<HTMLElement>('.modal-close-btn');
    if (closeBtnEl) closeBtnEl.style.display = 'block';

    // Wire up close button
    const modalCloseBtn = container.querySelector('#modalCloseBtn');
    if (modalCloseBtn) {
      modalCloseBtn.addEventListener('click', () => closeSettingsModal());
    }

    // Apply theme
    const theme = _deps.adapter.getThemeMode();
    container.classList.add(theme + '-mode');

    settingsModal.appendChild(container);
    document.body.appendChild(settingsModal);

    // Trigger animation after append
    requestAnimationFrame(() => {
      settingsModal!.classList.add('visible');
    });

    // Run popup JS directly via import (no eval)
    initPopup().catch((e: Error) => {
      console.error('[FeedFilter] Error running popup init:', e, e.stack);
    });
  } else {
    // Extension mode: load popup.html in iframe
    iframe = document.createElement('iframe');
    iframe.className = 'settings-modal-iframe';
    iframe.src = chrome.runtime.getURL('popup.html') + (section === 'local' ? '#local' : '');

    // Send current theme to iframe once it loads
    iframe.addEventListener('load', () => {
      const theme = _deps.adapter.getThemeMode();
      iframe!.contentWindow!.postMessage({ type: 'setTheme', theme }, '*');
    });

    settingsModal.appendChild(iframe);
    document.body.appendChild(settingsModal);
  }

  // Listen for messages from iframe
  let hasResized = false;
  const messageHandler = (event: MessageEvent<{ type?: string; height?: number }>) => {
    if (!event.data) return;
    if (event.data.type === 'closeSettingsModal') {
      closeSettingsModal();
      window.removeEventListener('message', messageHandler);
    } else if (event.data.type === 'settingsResize' && iframe) {
      if (!hasResized) {
        // First resize: set height without transition, then fade in
        hasResized = true;
        iframe.style.transition = 'transform 0.2s ease';
        iframe.style.height = event.data.height + 'px';
        requestAnimationFrame(() => {
          settingsModal!.classList.add('visible');
          // Re-enable height transitions for subsequent resizes
          setTimeout(() => {
            if (iframe) iframe.style.transition = '';
          }, 200);
        });
      } else {
        iframe.style.height = event.data.height + 'px';
      }
    }
  };
  window.addEventListener('message', messageHandler);

  // Close on overlay click (but not iframe click)
  const modal = settingsModal;
  modal.addEventListener('click', (e) => {
    if (e.target === modal) {
      closeSettingsModal();
    }
  });

  // Close on escape key
  const escHandler = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      closeSettingsModal();
      document.removeEventListener('keydown', escHandler);
    }
  };
  document.addEventListener('keydown', escHandler);
}

function closeSettingsModal() {
  if (settingsModal && settingsModal.isConnected) {
    settingsModal.classList.remove('visible');
    setTimeout(() => {
      if (settingsModal && settingsModal.isConnected) {
        settingsModal.remove();
      }
      settingsModal = null;
    }, 200);
  } else {
    settingsModal = null;
  }
}

// ==================== Filtered Toggle Buttons ====================

export function updateFilteredToggleButtons() {
  const containers = [filterPhrasesContainer, bottomFilterContainer, mobileFilterContainer];
  containers.forEach(container => {
    if (container && container.isConnected) {
      const toggleBtn = container.querySelector('.filtered-toggle-btn');
      if (toggleBtn) {
        if (filteredTabActive) {
          toggleBtn.classList.add('active');
        } else {
          toggleBtn.classList.remove('active');
        }
      }
    }
  });
}

export function updateFilteredTabCount() {
  const newCount = filteredPosts.length;
  const countText = `(${newCount})`;
  const shouldAnimate = newCount > previousFilteredCount;
  previousFilteredCount = newCount;

  // Publish the count in two places so platform adapters can stay in sync:
  //   1. A data attribute on `document.documentElement` — the persistent
  //      mirror. Newly-injected consumers (e.g. YT's mini-guide badge
  //      that gets created late) can read the current value directly.
  //   2. A CustomEvent — the change notifier. Consumers already in place
  //      re-render in response.
  // `filteredPosts.length` remains the single source of truth; these are
  // just publish surfaces.
  document.documentElement.dataset.bouncerFilteredCount = String(newCount);
  document.dispatchEvent(new CustomEvent('bouncer:filtered-count-changed', {
    detail: { count: newCount, animate: shouldAnimate },
  }));

  const containers = [filterPhrasesContainer, bottomFilterContainer, mobileFilterContainer];
  containers.forEach(container => {
    if (container && container.isConnected) {
      const countEl = container.querySelector('.filtered-toggle-count');
      if (countEl) {
        countEl.textContent = countText;
        if (shouldAnimate) {
          countEl.classList.remove('bump');
          void (countEl as HTMLElement).offsetWidth;
          countEl.classList.add('bump');
        }
      }
    }
  });

  // Also update iOS overlay "View filtered (N)" button
  _deps.updateIOSFilteredCount();

  // Update FAB badge
  const ffFabButton = _deps.getFFFabButton();
  if (ffFabButton && ffFabButton.isConnected) {
    const badge = ffFabButton.querySelector<HTMLElement>('.ff-fab-badge');
    if (badge) {
      badge.textContent = String(newCount);
      badge.style.display = newCount > 0 ? '' : 'none';
      if (shouldAnimate) {
        ffFabButton.classList.remove('ff-fab-bounce');
        void ffFabButton.offsetWidth;
        ffFabButton.classList.add('ff-fab-bounce');
      }
    }
  }
}

// ==================== Model Loading Progress ====================

export function updateModelLoadingProgress(statuses: Record<string, LocalModelStatus>, selectedModel: string) {
  const containers = [filterPhrasesContainer, bottomFilterContainer, mobileFilterContainer];

  const isLocalModel = selectedModel && selectedModel.startsWith('local:');
  if (!isLocalModel) {
    containers.forEach(container => {
      if (container && container.isConnected) {
        const loadingEl = container.querySelector<HTMLElement>('.filter-model-loading');
        if (loadingEl) loadingEl.style.display = 'none';
      }
    });

    return;
  }

  const modelId = selectedModel.split(':')[1];
  const status = statuses[modelId];

  if (!status) return;

  // The in-feed indicator is only for the multi-GB first download — the one
  // slow operation with real progress to report. Everything else stays
  // silent by design:
  //   - 'cached' is the dormant "downloaded but not loaded" state the engine
  //     rests in after its idle unload; nothing is in flight.
  //   - 'initializing' covers cache reloads (a few seconds of streaming the
  //     model from Cache Storage into the GPU, no incremental progress) —
  //     the per-post processing indicator already conveys activity there.
  // The runtime only emits download-progress events from the real network
  // path (see fetchAndCacheModel), so 'downloading' means a genuine download.
  // The popup shows its own badge for the other states.
  const isLoading = status.state === 'downloading';

  containers.forEach(container => {
    if (container && container.isConnected) {
      const loadingEl = container.querySelector<HTMLElement>('.filter-model-loading');
      if (!loadingEl) return;

      if (isLoading) {
        loadingEl.style.display = 'block';
        const textEl = loadingEl.querySelector('.model-loading-text')!;
        const fillEl = loadingEl.querySelector<HTMLElement>('.model-loading-progress-fill')!;

        textEl.textContent = status.text || 'Downloading on-device model...';
        fillEl.style.width = `${(status.progress || 0) * 100}%`;
      } else {
        loadingEl.style.display = 'none';
      }
    }
  });

}

export function initModelLoadingListener() {
  // Cache the selected model so download-progress events render synchronously
  // from changes.newValue. During a model download, localModelStatuses writes
  // fire many times per second; the previous getStorage() round-trip per
  // event queued behind that write flood, so the in-feed bar only caught up
  // in visible clumps. (The popup renders straight from the event payload,
  // which is why it was smooth while the in-feed bar was chunky.)
  let selectedModel = '';

  // Get initial state
  getStorage(['localModelStatuses', 'selectedModel']).then((data) => {
    selectedModel = (data.selectedModel as string) || '';
    if (data.localModelStatuses) {
      updateModelLoadingProgress(data.localModelStatuses, selectedModel);
    }
  }).catch(err => console.error('[UI] Failed to load model statuses:', err));

  // Listen for changes
  chrome.storage.onChanged.addListener((changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    if (areaName !== 'local') return;

    if (changes.selectedModel) {
      selectedModel = (changes.selectedModel.newValue as string) || '';
      getStorage(['localModelStatuses']).then((data) => {
        updateModelLoadingProgress(data.localModelStatuses || {}, selectedModel);
      }).catch(err => console.error('[UI] Failed to get model statuses:', err));
    }

    if (changes.localModelStatuses) {
      const newStatuses = (changes.localModelStatuses.newValue || {}) as Record<string, LocalModelStatus>;
      const oldStatuses = (changes.localModelStatuses.oldValue || {}) as Record<string, LocalModelStatus>;

      updateModelLoadingProgress(newStatuses, selectedModel);

      // Check if selected local model just became ready - trigger re-evaluation
      if (selectedModel?.startsWith('local:')) {
        const modelId = selectedModel.split(':')[1];
        const oldState = oldStatuses[modelId]?.state;
        const newState = newStatuses[modelId]?.state;

        if (newState === 'ready' && oldState && oldState !== 'ready') {
          _deps.processExistingPosts();
        }
      }
    }
  });
}

// ==================== Filtered Tab / Modal ====================

export function toggleFilteredTab(active: boolean) {
  if (active === filteredTabActive) return;
  filteredTabActive = active;

  if (active) {
    if (!filteredModalBackdrop || !filteredModalBackdrop.isConnected) {
      filteredModalBackdrop = document.createElement('div');
      filteredModalBackdrop.className = 'filtered-modal-backdrop';

      filteredViewContainer = document.createElement('div');
      filteredViewContainer.className = 'filtered-view-container';
      // linkedin adaptation: tag the panel so its posts adopt LinkedIn's
      // card visual style (white card, off-white feed background, etc.).
      if (_deps.adapter.siteId === 'linkedin') {
        filteredViewContainer.classList.add('filtered-view-container--linkedin');
      }

      const header = document.createElement('div');
      header.className = 'filtered-modal-header';
      header.replaceChildren(parseHTML(`
        <button class="filtered-modal-close" aria-label="Close">
          <svg viewBox="0 0 24 24"><path d="M10.59 12L4.54 5.96l1.42-1.42L12 10.59l6.04-6.05 1.42 1.42L13.41 12l6.05 6.04-1.42 1.42L12 13.41l-6.04 6.05-1.42-1.42L10.59 12z"></path></svg>
        </button>
        <span class="filtered-modal-title">${_deps.adapter.siteId === 'youtube' ? 'Filtered videos' : 'Filtered posts'}</span>
      `));

      const content = document.createElement('div');
      content.className = 'filtered-modal-content';

      filteredViewContainer.appendChild(header);
      filteredViewContainer.appendChild(content);
      filteredModalBackdrop.appendChild(filteredViewContainer);
      document.body.appendChild(filteredModalBackdrop);

      filteredModalBackdrop.addEventListener('click', (e) => {
        if (e.target === filteredModalBackdrop) {
          toggleFilteredTab(false);
          updateFilteredToggleButtons();
        }
      });

      header.querySelector('.filtered-modal-close')!.addEventListener('click', () => {
        toggleFilteredTab(false);
        updateFilteredToggleButtons();
      });

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && filteredTabActive) {
          toggleFilteredTab(false);
          updateFilteredToggleButtons();
        }
      });

      updateTheme();
    }

    filteredModalBackdrop.classList.add('visible');
    renderFilteredPostsView(filteredViewContainer!.querySelector('.filtered-modal-content')!);
  } else {
    if (filteredModalBackdrop) {
      filteredModalBackdrop.classList.remove('visible');
    }

    // Restore verification bars that may have been removed while on Filtered tab
    restoreVerificationBars();
  }
}

// Unhide a filtered post's original article in the feed (if it's still
// mounted) and clear its filtered state so it won't re-hide without a fresh
// evaluation. Shared by Restore and "Don't filter account".
function unhideInFeed(postContent: PostContent): void {
  for (const article of _deps.findPosts()) {
    const postUrl = _deps.adapter.getPostUrl(article);
    if (postUrl && postContent.postUrl && postUrl.includes(postContent.postUrl)) {
      const container = _deps.adapter.getPostContainer(article);
      container.style.display = '';
      container.style.visibility = '';
      delete container.dataset.filteredByExtension;
      article.style.opacity = '';
      article.style.transition = '';
      _deps.processedPosts.delete(article);
      markPostVerified(article);
      break;
    }
  }
}

// Re-render the filtered-posts panel that a card action button lives in.
function rerenderPanelAround(btn: HTMLElement): void {
  updateFilteredTabCount();
  const outerContainer = btn.closest('.filtered-view-container') || btn.closest('.ff-ios-filtered-modal-backdrop');
  const innerContainer = outerContainer?.querySelector('.filtered-modal-content') || outerContainer?.querySelector('.ff-ios-filtered-modal-content');
  if (innerContainer) renderFilteredPostsView(innerContainer);
}

// Restores every filtered post whose author is in `identities` (normalized,
// see exclusionIdentity) — unhidden in the feed, removed from the panel —
// then re-renders whichever filtered-posts panel is open. Run on every
// excluded-accounts addition, whatever the source. No cache override
// (unlike Restore): evaluatePost checks the excluded list before the cache,
// so these stay visible while the account is excluded, and if it's
// un-excluded later the original cached verdict hides them again without
// another model call.
export function restoreFilteredPostsByAccounts(identities: Set<string>): void {
  const siteId = _deps.adapter.siteId;
  const matching = filteredPosts.filter(p => {
    const identity = exclusionIdentity(siteId, p.post);
    return identity !== null && identities.has(identity);
  });
  if (matching.length === 0) return;
  for (const p of matching) {
    const key = p.post.postUrl || p.evaluationText.substring(0, 200);
    const idx = filteredPosts.indexOf(p);
    if (idx !== -1) filteredPosts.splice(idx, 1);
    filteredPostKeys.delete(key);
    unhideInFeed(p.post);
  }

  updateFilteredTabCount();
  const openPanel = (filteredTabActive && filteredViewContainer?.querySelector('.filtered-modal-content'))
    || document.querySelector('.ff-ios-filtered-modal-content');
  if (openPanel) renderFilteredPostsView(openPanel);
}

// Builds the actions row shared by the filtered-post card layouts: a quiet
// "Restore this post" first (the common, one-off action), then "Never filter
// @handle" when the post has a usable author identity. Side by side pills on
// desktop; stacked full-width rectangles in the mobile apps.
function buildCardActionsRow(post: FilteredPost, postContent: PostContent): HTMLElement {
  const actions = document.createElement('div');
  actions.className = 'slop-post-actions';
  actions.appendChild(createRestoreButton(post, postContent));
  const excludeBtn = createExcludeAccountButton(post, postContent);
  if (excludeBtn) actions.appendChild(excludeBtn);
  return actions;
}

// Builds the "Restore this post" button shared by every filtered-post layout. Clicking
// it reports a false positive, removes the post from the panel, unhides the
// original article in the feed, and overrides the cache so re-evaluation
// keeps the post visible.
function createRestoreButton(post: FilteredPost, postContent: PostContent): HTMLButtonElement {
  const noun = _deps.adapter.siteId === 'youtube' ? 'video' : 'post';
  const restoreBtn = document.createElement('button');
  restoreBtn.className = 'slop-restore slop-action-pill';
  restoreBtn.textContent = `Restore this ${noun}`;
  restoreBtn.title = `Show this ${noun} and keep it visible`;
  restoreBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    chrome.runtime.sendMessage({
      type: 'sendFeedback',
      siteId: _deps.adapter.siteId,
      postUrl: postContent.postUrl || null,
      tweetData: { text: post.evaluationText, imageUrls: postContent.imageUrls || [] },
      rawResponse: post.rawResponse || '',
      reasoning: post.reasoning || '',
      decision: 'false_positive'
    }).catch(err => console.error('[Bouncer] Undo feedback error:', err));

    // Remove from filtered posts list
    const key = postContent.postUrl || post.evaluationText.substring(0, 200);
    const idx = filteredPosts.findIndex(p => (p.post.postUrl || p.evaluationText.substring(0, 200)) === key);
    if (idx !== -1) filteredPosts.splice(idx, 1);
    filteredPostKeys.delete(key);

    // Try to unhide original article in the feed
    unhideInFeed(postContent);

    // Override cache so re-evaluation keeps post visible
    chrome.runtime.sendMessage({
      type: 'overrideCacheEntry',
      post: post.evaluationText,
      imageUrls: postContent.imageUrls || [],
      postUrl: postContent.postUrl || null,
      siteId: _deps.adapter.siteId,
      shouldHide: false,
      reasoning: 'User reported: false positive'
    }).catch(err => console.error('[Bouncer] Override cache error:', err));

    rerenderPanelAround(restoreBtn);
  });
  return restoreBtn;
}

// "Never filter @handle" button: adds the post's author to the per-site
// excluded-accounts list (their future posts skip classification entirely),
// then restores every currently-filtered post from that account — unhidden in
// the feed and removed from the panel. Null when the post has no usable
// identity.
function createExcludeAccountButton(post: FilteredPost, postContent: PostContent): HTMLButtonElement | null {
  const siteId = _deps.adapter.siteId;
  const identity = exclusionIdentity(siteId, postContent);
  if (!identity) return null;

  // Display form: the author's name on LinkedIn/Facebook, the original-case
  // @handle elsewhere (the store path may hand us a bare handle — re-add the @).
  const byName = identifiesAccountsByName(siteId);
  let display = byName ? postContent.author : postContent.handle.replace(/^\//, '');
  if (!byName && !display.startsWith('@')) display = `@${display}`;

  const noun = siteId === 'youtube' ? 'videos' : 'posts';
  const btn = document.createElement('button');
  btn.className = 'slop-exclude-account slop-action-pill';
  btn.title = `Never filter ${noun} from ${display}`;
  const labelSpan = document.createElement('span');
  labelSpan.className = 'slop-exclude-account-label';
  labelSpan.textContent = `Never filter ${display}`;
  btn.appendChild(labelSpan);
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    (async () => {
      // The storage listener in content/index.ts restores this author's
      // filtered posts on the write, same as for additions from the popup
      // or native settings. If the account was somehow already excluded
      // (stale panel), there's no write to trigger it, so restore here.
      const existing = await getExcludedAccounts(siteId);
      if (existing.includes(identity)) {
        restoreFilteredPostsByAccounts(new Set([identity]));
      } else {
        await setExcludedAccounts(siteId, [...existing, identity]);
      }
    })().catch(err => console.error('[Bouncer] Exclude account error:', err));
  });
  return btn;
}

// Wraps a built card in an <a> (so middle-click / ctrl-click open natively)
// while keeping clicks on buttons/actions from navigating.
function wrapInPostLink(card: HTMLElement, postUrl: string | null | undefined): HTMLElement {
  if (!postUrl) return card;
  const link = document.createElement('a');
  link.href = postUrl;
  link.className = 'slop-post-link';
  link.addEventListener('click', (e) => {
    if ((e.target as Element).closest('button, [role="button"], .slop-restore, .slop-post-actions')) {
      e.preventDefault();
    }
  });
  link.appendChild(card);
  return link;
}

// YouTube-specific filtered-post card: thumbnail on top, then a channel-avatar
// row with the video title, channel name and view/age metadata — mirroring
// YouTube's own grid video lockups rather than the Twitter tweet layout.
function buildYouTubeCard(post: FilteredPost): HTMLElement {
  const { post: postContent } = post;
  const isShort = !!postContent.postUrl?.includes('/shorts/');

  const wrapper = document.createElement('div');
  wrapper.className = 'slop-post-wrapper yt-card';

  const card = document.createElement('div');
  card.className = 'yt-card-inner';

  // Category tag sits in its own right-aligned row above the thumbnail.
  if (post.category) {
    const tagRow = document.createElement('div');
    tagRow.className = 'yt-card-tag-row';
    const tag = document.createElement('span');
    tag.className = 'slop-category-tag yt-card-tag';
    tag.textContent = post.category.toUpperCase();
    tagRow.appendChild(tag);
    card.appendChild(tagRow);
  }

  // Thumbnail (prefer the adapter's higher-quality display URL)
  const displayUrls = postContent.displayImageUrls?.length
    ? postContent.displayImageUrls
    : postContent.imageUrls;
  const thumb = document.createElement('div');
  thumb.className = 'yt-card-thumb';
  if (isShort) thumb.classList.add('yt-card-thumb-short');
  if (displayUrls && displayUrls.length > 0 && !postContent.mediaBlurred) {
    const img = document.createElement('img');
    img.src = displayUrls[0];
    img.loading = 'lazy';
    thumb.appendChild(img);
  } else {
    thumb.classList.add('yt-card-thumb-empty');
  }
  card.appendChild(thumb);

  // Info row: channel avatar + text column
  const info = document.createElement('div');
  info.className = 'yt-card-info';

  const avatar = document.createElement('div');
  avatar.className = 'yt-card-avatar';
  if (postContent.avatarUrl) {
    const img = document.createElement('img');
    img.src = postContent.avatarUrl;
    avatar.appendChild(img);
  } else if (isShort) {
    avatar.classList.add('slop-avatar-shorts');
    avatar.replaceChildren(parseHTML(
      '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<path d="M17.77 10.32l-1.2-.5L18 9.06a3.74 3.74 0 0 0-3.5-6.62L6.18 6.83a3.74 3.74 0 0 0 .04 6.62l1.2.5L6 14.94a3.74 3.74 0 0 0 3.5 6.62l8.32-4.39a3.74 3.74 0 0 0-.04-6.85zM10 15.5v-7l6 3.5-6 3.5z" fill="currentColor"/>' +
      '</svg>'
    ));
  } else {
    const initial = (postContent.author?.[0] || '?').toUpperCase();
    const fallback = document.createElement('span');
    fallback.className = 'slop-avatar-initial';
    fallback.textContent = initial;
    avatar.appendChild(fallback);
  }
  info.appendChild(avatar);

  const textCol = document.createElement('div');
  textCol.className = 'yt-card-text';

  const title = document.createElement('div');
  title.className = 'yt-card-title';
  if (postContent.textHtml) {
    title.replaceChildren(DOMPurify.sanitize(postContent.textHtml, { RETURN_DOM_FRAGMENT: true }));
  } else {
    title.textContent = postContent.text || post.evaluationText;
  }
  textCol.appendChild(title);

  if (postContent.author) {
    const channel = document.createElement('div');
    channel.className = 'yt-card-channel';
    channel.textContent = postContent.author;
    textCol.appendChild(channel);
  }
  if (postContent.timeText) {
    const meta = document.createElement('div');
    meta.className = 'yt-card-meta';
    meta.textContent = postContent.timeText;
    textCol.appendChild(meta);
  }
  info.appendChild(textCol);
  card.appendChild(info);

  // Reasoning
  const reasoning = document.createElement('div');
  reasoning.className = 'slop-post-reasoning yt-card-reasoning';
  reasoning.textContent = cleanReasoning(post.reasoning) || 'Filtered';
  card.appendChild(reasoning);

  // Actions
  card.appendChild(buildCardActionsRow(post, postContent));

  wrapper.appendChild(wrapInPostLink(card, postContent.postUrl));
  return wrapper;
}

export function renderFilteredPostsView(container: Element) {
  const noun = _deps.adapter.siteId === 'youtube' ? 'videos' : 'posts';
  if (filteredPosts.length === 0) {
    container.replaceChildren(parseHTML(`
      <div class="filtered-posts-container">
        <div class="filtered-posts-empty">
          No ${noun} have been filtered out in this session.<br>
          Removed ${noun} will appear here.
        </div>
      </div>
    `));
    return;
  }

  // Create a container for the posts
  container.replaceChildren(parseHTML('<div class="slop-posts-container"></div>'));
  const postsContainer = container.querySelector('.slop-posts-container')!;

  const isYouTube = _deps.adapter.siteId === 'youtube';

  // Render posts in reverse order (newest first); YouTube uses video lockups,
  // every other platform uses the tweet-style card.
  [...filteredPosts].reverse().forEach((post) => {
    const card = isYouTube ? buildYouTubeCard(post) : buildTwitterCard(post);
    // Lets the feed's filtered-posts gallery scroll the panel to a post.
    card.dataset.filteredKey = post.post.postUrl || post.evaluationText.substring(0, 200);
    postsContainer.appendChild(card);
  });
}

// linkedin adaptation: static SVG icons used inside LinkedIn filtered-post
// cards. Defined here so buildTwitterCard's LinkedIn branch can pull them in
// without leaking the implementation into a public/exported surface.
function _liLinkedInBadge(): SVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '16'); svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-label', 'LinkedIn'); svg.setAttribute('role', 'img');
  svg.classList.add('slop-li-badge-icon');
  const bg = document.createElementNS(ns, 'rect');
  bg.setAttribute('width', '16'); bg.setAttribute('height', '16');
  bg.setAttribute('rx', '3'); bg.setAttribute('fill', '#0A66C2');
  svg.appendChild(bg);
  const iStem = document.createElementNS(ns, 'rect');
  iStem.setAttribute('x', '2.5'); iStem.setAttribute('y', '6');
  iStem.setAttribute('width', '2'); iStem.setAttribute('height', '7');
  iStem.setAttribute('fill', 'white');
  svg.appendChild(iStem);
  const iDot = document.createElementNS(ns, 'circle');
  iDot.setAttribute('cx', '3.5'); iDot.setAttribute('cy', '4'); iDot.setAttribute('r', '1.2');
  iDot.setAttribute('fill', 'white');
  svg.appendChild(iDot);
  const n = document.createElementNS(ns, 'path');
  n.setAttribute('fill', 'white');
  n.setAttribute('d', 'M6.5 6h2v1.1C8.8 6.4 9.5 6 10.5 6 12.2 6 12.5 7.2 12.5 8.8V13h-2V9.3c0-.8-.2-1.4-1-1.4-.9 0-1 .6-1 1.5V13H6.5V6z');
  svg.appendChild(n);
  return svg;
}
function _liGlobeIcon(): SVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '14'); svg.setAttribute('height', '14');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('slop-li-globe-icon');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('fill', 'currentColor');
  p.setAttribute('d', 'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zM3.1 8.5h2.1c.1.9.3 1.8.6 2.5A5.5 5.5 0 0 1 3.1 8.5zm0-1A5.5 5.5 0 0 1 5.8 5c-.3.7-.5 1.6-.6 2.5H3.1zM8 13c-.5 0-1.4-1.6-1.6-3.5h3.2C9.4 11.4 8.5 13 8 13zm-1.6-4.5c.1-1.1.4-2 .8-2.7.2-.3.5-.5.8-.5s.6.2.8.5c.4.7.7 1.6.8 2.7H6.4zm4.5 0c-.1-.9-.3-1.8-.6-2.5A5.5 5.5 0 0 1 12.9 8.5h-2zm2 1a5.5 5.5 0 0 1-2.8 2.5c.3-.7.5-1.6.6-2.5h2.2z');
  svg.appendChild(p);
  return svg;
}

// Twitter-style filtered-post card: avatar + body (name/handle, text, optional
// quote, media, reasoning). LinkedIn shares this function but rearranges
// avatar+meta into a header above a full-width body, swaps in LinkedIn-style
// name/headline/time elements, and adds a "…more" expander for long text.
// See buildYouTubeCard for the thumbnail-first YouTube layout.
function buildTwitterCard(post: FilteredPost): HTMLElement {
  const isLinkedIn = _deps.adapter.siteId === 'linkedin';
  const { post: postContent } = post;
  const wrapper = document.createElement('div');
  wrapper.className = 'slop-post-wrapper';

  // Main post row: avatar + body
  const postRow = document.createElement('div');
  postRow.className = 'slop-post';

  // Repost header — mirrors the "<name> reposted" socialContext line above
  // the tweet, since the card below shows the ORIGINAL author's name/avatar.
  if (postContent.isRepost) {
    const repostRow = document.createElement('div');
    repostRow.className = 'slop-repost-header';
    repostRow.replaceChildren(parseHTML(
      '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">' +
      '<path fill="currentColor" d="M4.75 3.79l4.603 4.3-1.706 1.82L6 8.38v7.37c0 .97.784 1.75 1.75 1.75H13V20H7.75c-2.347 0-4.25-1.9-4.25-4.25V8.38L1.853 9.91.147 8.09l4.603-4.3zm11.5 2.71H11V4h5.25c2.347 0 4.25 1.9 4.25 4.25v7.37l1.647-1.53 1.706 1.82-4.603 4.3-4.603-4.3 1.706-1.82L18 15.62V8.25c0-.97-.784-1.75-1.75-1.75z"/>' +
      '</svg>'
    ));
    const label = document.createElement('span');
    label.textContent = postContent.repostHeader || 'Reposted';
    repostRow.appendChild(label);
    wrapper.appendChild(repostRow);
  }

  // Avatar — show image if available, otherwise show initial as fallback
  const avatar = document.createElement('div');
  avatar.className = 'slop-post-avatar';
  const isShort = !!postContent.postUrl?.includes('/shorts/');
  if (postContent.avatarUrl) {
    const img = document.createElement('img');
    img.src = postContent.avatarUrl;
    avatar.appendChild(img);
  } else if (isShort) {
    // Shorts don't expose channel info in the lockup payload, so an avatar
    // initial would just be "?". Render the Shorts glyph instead.
    avatar.classList.add('slop-avatar-shorts');
    avatar.replaceChildren(parseHTML(
      '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
      '<path d="M17.77 10.32l-1.2-.5L18 9.06a3.74 3.74 0 0 0-3.5-6.62L6.18 6.83a3.74 3.74 0 0 0 .04 6.62l1.2.5L6 14.94a3.74 3.74 0 0 0 3.5 6.62l8.32-4.39a3.74 3.74 0 0 0-.04-6.85zM10 15.5v-7l6 3.5-6 3.5z" fill="currentColor"/>' +
      '</svg>'
    ));
  } else {
    // Fallback: show first letter of display name or handle
    const initial = (postContent.author?.[0] || postContent.handle?.[1] || '?').toUpperCase();
    const fallback = document.createElement('span');
    fallback.className = 'slop-avatar-initial';
    fallback.textContent = initial;
    avatar.appendChild(fallback);
  }
  // linkedin adaptation: avatar gets appended later as part of the header row
  // (above the body). For everything else it goes side-by-side with the body.
  if (!isLinkedIn) {
    postRow.appendChild(avatar);
  }

  // Body
  const body = document.createElement('div');
  body.className = 'slop-post-body';

  // Top row: meta + category tag
  const top = document.createElement('div');
  top.className = 'slop-post-top';

  const meta = document.createElement('div');
  meta.className = 'slop-post-meta';
  if (isLinkedIn) {
    // linkedin adaptation: structured 3-row header matching LinkedIn's
    // native card. Row 1: [name] [in badge] • [degree]; Row 2: [headline,
    // truncated]; Row 3: [time] • [globe icon].
    const nameRow = document.createElement('div');
    nameRow.className = 'slop-post-name-row';
    if (postContent.author) {
      const nameSpan = document.createElement('span');
      nameSpan.className = 'slop-post-name';
      nameSpan.textContent = postContent.author;
      nameRow.appendChild(nameSpan);
    }
    nameRow.appendChild(_liLinkedInBadge());
    if (postContent.degree) {
      const sep = document.createElement('span');
      sep.className = 'slop-post-degree-sep';
      sep.setAttribute('aria-hidden', 'true');
      sep.textContent = ' • ';
      nameRow.appendChild(sep);
      const degSpan = document.createElement('span');
      degSpan.className = 'slop-post-degree';
      degSpan.textContent = postContent.degree;
      nameRow.appendChild(degSpan);
    }
    meta.appendChild(nameRow);

    if (postContent.handle) {
      // LinkedIn re-purposes the handle slot as the author's headline.
      const headline = document.createElement('span');
      headline.className = 'slop-post-handle slop-post-linkedin-headline';
      headline.textContent = postContent.handle;
      meta.appendChild(headline);
    }

    if (postContent.timeText) {
      const timeRow = document.createElement('div');
      timeRow.className = 'slop-post-time-row';
      const timeSpan = document.createElement('span');
      timeSpan.textContent = postContent.timeText;
      timeRow.appendChild(timeSpan);
      const sep = document.createElement('span');
      sep.setAttribute('aria-hidden', 'true');
      sep.textContent = ' • ';
      timeRow.appendChild(sep);
      timeRow.appendChild(_liGlobeIcon());
      meta.appendChild(timeRow);
    }
  } else {
    if (postContent.author) {
      // Extract display name — author field has "DisplayName@handle · time" concatenated
      // Use handle to split if available, otherwise use full author string
      let displayName = postContent.author;
      if (postContent.handle) {
        const handleIdx = displayName.indexOf(postContent.handle);
        if (handleIdx > 0) displayName = displayName.substring(0, handleIdx);
      }
      const nameSpan = document.createElement('span');
      nameSpan.className = 'slop-post-name';
      nameSpan.textContent = displayName;
      meta.appendChild(nameSpan);
    }
    // YouTube's `handle` (e.g. "/@channel") and `timeText` (e.g. "1.2M views • 3 months ago")
    // aren't meaningful identity in the filtered card the way Twitter's `@handle` / "2h" are.
    if ((postContent.handle || postContent.timeText) && _deps.adapter.siteId !== 'youtube') {
      const handleSpan = document.createElement('span');
      handleSpan.className = 'slop-post-handle';
      const parts = [postContent.handle, postContent.timeText].filter(Boolean);
      handleSpan.textContent = parts.join(' · ');
      meta.appendChild(handleSpan);
    }
  }
  top.appendChild(meta);

  if (post.category) {
    // table_yesno (LiteRT-LM local Gemma) produces a comma-joined list of
    // matched categories; the single-category XML path stores one name.
    // Either way, split + render one badge per match. Wrap the tags in a
    // flex group so `.slop-post-top`'s `justify-content: space-between`
    // doesn't distribute siblings across the right column — keep them
    // 5px apart instead.
    const names = post.category.split(',').map(s => s.trim()).filter(Boolean);
    if (names.length > 0) {
      const tagGroup = document.createElement('div');
      tagGroup.style.display = 'flex';
      tagGroup.style.gap = '5px';
      tagGroup.style.marginLeft = '8px';
      for (const name of names) {
        const tag = document.createElement('span');
        tag.className = 'slop-category-tag';
        tag.style.marginLeft = '0';
        tag.textContent = name.toUpperCase();
        tagGroup.appendChild(tag);
      }
      top.appendChild(tagGroup);
    }
  }
  body.appendChild(top);

  // Tweet text — use sanitized HTML to preserve links/emojis/formatting
  let textDiv: HTMLElement | null = null;
  if (postContent.textHtml) {
    textDiv = document.createElement('div');
    textDiv.className = 'slop-post-text';
    textDiv.replaceChildren(DOMPurify.sanitize(postContent.textHtml, { RETURN_DOM_FRAGMENT: true }));
    body.appendChild(textDiv);
  } else if (post.evaluationText) {
    textDiv = document.createElement('div');
    textDiv.className = 'slop-post-text';
    textDiv.textContent = post.evaluationText;
    body.appendChild(textDiv);
  }

  // linkedin adaptation: collapse long posts to ~5 lines with a "…more"
  // button, matching LinkedIn's own expandable post behaviour.
  if (isLinkedIn && textDiv) {
    const textLen = textDiv.textContent?.length ?? 0;
    if (textLen > 280) {
      const collapsibleEl = textDiv;
      collapsibleEl.classList.add('slop-post-text--collapsible');
      const expandBtn = document.createElement('button');
      expandBtn.className = 'slop-post-expand-btn';
      expandBtn.textContent = '…more';
      expandBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        collapsibleEl.classList.remove('slop-post-text--collapsible');
        expandBtn.remove();
      });
      body.appendChild(expandBtn);
    }
  }

  // Quote tweet — render as a mini-card with avatar, author, and text
  if (postContent.quote) {
    const quoteBox = document.createElement('div');
    quoteBox.className = 'slop-quote-box';

    // Quote header: avatar + author info
    const quoteHeader = document.createElement('div');
    quoteHeader.className = 'slop-quote-header';

    if (postContent.quote.avatarUrl) {
      const qAvatar = document.createElement('img');
      qAvatar.className = 'slop-quote-avatar';
      qAvatar.src = postContent.quote.avatarUrl;
      quoteHeader.appendChild(qAvatar);
    }

    if (postContent.quote.author) {
      let qDisplayName = postContent.quote.author;
      if (postContent.quote.handle) {
        const idx = qDisplayName.indexOf(postContent.quote.handle);
        if (idx > 0) qDisplayName = qDisplayName.substring(0, idx);
      }
      const qName = document.createElement('span');
      qName.className = 'slop-quote-name';
      qName.textContent = qDisplayName;
      quoteHeader.appendChild(qName);
    }
    if (postContent.quote.handle || postContent.quote.timeText) {
      const qMeta = document.createElement('span');
      qMeta.className = 'slop-quote-handle';
      const parts = [postContent.quote.handle, postContent.quote.timeText].filter(Boolean);
      qMeta.textContent = parts.join(' · ');
      quoteHeader.appendChild(qMeta);
    }
    quoteBox.appendChild(quoteHeader);

    // Quote text
    if (postContent.quote.textHtml) {
      const quoteText = document.createElement('div');
      quoteText.className = 'slop-quote-text';
      quoteText.replaceChildren(DOMPurify.sanitize(postContent.quote.textHtml, { RETURN_DOM_FRAGMENT: true }));
      quoteBox.appendChild(quoteText);
    }

    body.appendChild(quoteBox);
  }

  // Images (skip if media was blurred/age-restricted on the platform).
  // Prefer the adapter's higher-quality display URLs when present
  // (e.g. YouTube's original AVIF/JPEG lockup thumb); fall back to the
  // classifier payload (smaller, JPEG-only).
  const displayUrls = postContent.displayImageUrls?.length
    ? postContent.displayImageUrls
    : postContent.imageUrls;
  if (displayUrls && displayUrls.length > 0 && !postContent.mediaBlurred) {
    const mediaContainer = document.createElement('div');
    mediaContainer.className = 'slop-media-container';
    displayUrls.forEach(url => {
      const img = document.createElement('img');
      img.src = url;
      img.className = 'slop-media-image';
      img.loading = 'lazy';
      mediaContainer.appendChild(img);
    });
    body.appendChild(mediaContainer);
  }

  // Reasoning
  const reasoning = document.createElement('div');
  reasoning.className = 'slop-post-reasoning';
  reasoning.textContent = cleanReasoning(post.reasoning) || 'Filtered';
  body.appendChild(reasoning);

  // Actions row
  body.appendChild(buildCardActionsRow(post, postContent));

  if (isLinkedIn) {
    // linkedin adaptation: header row (avatar + meta/top) sits ABOVE the
    // full-width body. The top block was appended to body earlier; pull it
    // back out so it lives in the header instead.
    const liHeader = document.createElement('div');
    liHeader.className = 'slop-post-linkedin-header';
    liHeader.appendChild(avatar);
    body.removeChild(top);
    liHeader.appendChild(top);
    postRow.classList.add('slop-post--linkedin');
    postRow.appendChild(liHeader);
    postRow.appendChild(body);
  } else {
    postRow.appendChild(body);
  }

  // Wrap in a real <a> so middle-click / ctrl-click open in new tab natively
  wrapper.appendChild(wrapInPostLink(postRow, postContent.postUrl));

  return wrapper;
}

// ==================== Filtered Post Storage ====================

export function storeFilteredPost(article: HTMLElement, contentObj: PostContent, reasoning: string, rawResponse = '', category: string | null = null, matches: string[] | null = null) {
  // Use postUrl or content hash as dedup key
  const evalText = formatPostForEvaluation(contentObj);
  const key = contentObj.postUrl || evalText.substring(0, 200);
  if (filteredPostKeys.has(key)) {
    return; // Already stored
  }
  filteredPostKeys.add(key);

  filteredPosts.push({
    post: contentObj,
    evaluationText: evalText,
    reasoning,
    rawResponse,
    category: category || null,
    matches,
    timestamp: Date.now()
  });
  while (filteredPosts.length > MAX_FILTERED_POSTS) {
    const evicted = filteredPosts.shift()!;
    filteredPostKeys.delete(evicted.post.postUrl || evicted.evaluationText.substring(0, 200));
  }
  updateFilteredTabCount();
}

// ==================== Verification Bars ====================

export function getVerificationBar(article: HTMLElement) {
  let bar = article.querySelector('.post-verification-bar');
  if (!bar) {
    article.style.position = 'relative';
    bar = document.createElement('div');
    bar.className = 'post-verification-bar';
    article.insertBefore(bar, article.firstChild);
  }
  return bar;
}

// Cap how long a post stays visually greyed-out. Processing may continue past
// this — we just stop dimming the post so a slow classification doesn't leave
// the user staring at a grey card.
const PENDING_DIM_CAP_MS = 3000;
const pendingDimTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function clearPendingDimTimer(article: HTMLElement) {
  const t = pendingDimTimers.get(article);
  if (t) {
    clearTimeout(t);
    pendingDimTimers.delete(article);
  }
}

export function markPostPending(article: HTMLElement) {
  const bar = getVerificationBar(article);
  bar.classList.remove('verified', 'api-error');
  bar.classList.add('pending');
  article.setAttribute('data-ff-pending', '');
  _deps.pendingPosts.add(article);
  article.dataset.pendingStartTime = Date.now().toString();

  clearPendingDimTimer(article);
  pendingDimTimers.set(article, setTimeout(() => {
    article.removeAttribute('data-ff-pending');
    bar.classList.remove('pending');
    pendingDimTimers.delete(article);
    // Defensively restore opacity on the article's direct children. The dim
    // is normally CSS-only via [data-ff-pending], so removing the attribute
    // should be enough — but if anything else left an inline opacity behind
    // the post would stay greyed past the cap. Skip the verification bar to
    // match the CSS exclusion.
    article.style.opacity = '';
    for (const child of Array.from(article.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (child.classList.contains('post-verification-bar')) continue;
      child.style.opacity = '';
    }
  }, PENDING_DIM_CAP_MS));
}

export function markPostVerified(article: HTMLElement) {
  const bar = getVerificationBar(article);
  bar.classList.remove('pending', 'api-error');
  bar.classList.add('verified');
  article.removeAttribute('data-ff-pending');
  _deps.pendingPosts.delete(article);
  delete article.dataset.pendingStartTime;
  clearPendingDimTimer(article);
}

export function restoreVerificationBars() {
  const posts = _deps.findPosts();
  posts.forEach(article => {
    if (_deps.processedPosts.has(article) && _deps.postReasonings.has(article)) {
      const stored = _deps.postReasonings.get(article)!;
      if (!stored.shouldHide) {
        const existingBar = article.querySelector('.post-verification-bar');
        if (!existingBar) {
          markPostVerified(article);
        }
      }
    }
  });
}

// ==================== Post Hiding ====================

export function hidePost(article: HTMLElement) {
  _deps.pendingPosts.delete(article);
  delete article.dataset.pendingStartTime;
  article.removeAttribute('data-ff-pending');
  clearPendingDimTimer(article);

  _deps.adapter.hidePost(article);
}

// ==================== Reasoning Popup ====================

export function showReasoningPopup(article: HTMLElement, x: number, y: number) {
  hideReasoningPopup();

  const content = _deps.extractPostContent(article);
  const stored = _deps.postReasonings.get(article);

  const popup = document.createElement('div');
  popup.className = 'post-filter-reasoning-popup';

  // Header status reflects the overall post-level state: PENDING until the
  // race resolves, then HIDDEN / KEPT / ERROR. Tabs below show per-detector
  // reasoning when the multi-detector flow is in play.
  let statusClass: string, statusText: string;
  if (stored?.isApiError) {
    statusClass = 'status-error';
    statusText = 'ERROR';
  } else if (stored?.shouldHide) {
    statusClass = 'status-hide';
    statusText = 'HIDDEN';
  } else if (stored) {
    statusClass = 'status-show';
    statusText = 'KEPT';
  } else {
    statusClass = 'status-pending';
    statusText = 'PENDING';
  }

  const detectorEntry = postDetectorStates.get(article);
  const rawResponseSection = stored?.rawResponse ? `
    <details class="reasoning-debug">
      <summary>Raw Model Response</summary>
      <pre class="reasoning-debug-html">${escapeHtml(stored.rawResponse)}</pre>
    </details>
  ` : '';

  let bodyHtml: string;
  if (detectorEntry && detectorEntry.names.length > 0) {
    // Pick which tab is active. Preserve user selection if still valid;
    // otherwise default to the highest-priority detector (index 0).
    const activeName = (activePopupTab && detectorEntry.byName.has(activePopupTab))
      ? activePopupTab
      : detectorEntry.names[0];
    activePopupTab = activeName;

    const tabsHtml = detectorEntry.names.map(name => {
      const s = detectorEntry.byName.get(name)!;
      const dot = s.status === 'pending' ? 'pending'
                : s.status === 'error' ? 'error'
                : s.status === 'skipped' ? 'skipped'
                : s.shouldHide ? 'hide' : 'keep';
      const isActive = name === activeName;
      return `<button class="reasoning-tab ${isActive ? 'active' : ''}" data-detector="${escapeHtml(name)}">
        <span class="reasoning-tab-dot reasoning-tab-dot-${dot}"></span>
        ${escapeHtml(detectorLabel(name))}
      </button>`;
    }).join('');

    const active = detectorEntry.byName.get(activeName)!;
    let tabBody: string;
    if (active.status === 'pending') {
      tabBody = `<div class="reasoning-text reasoning-text-pending">Waiting for ${escapeHtml(detectorLabel(activeName))}…</div>`;
    } else if (active.status === 'error') {
      tabBody = `<div class="reasoning-text reasoning-text-error">${escapeHtml(detectorLabel(activeName))} failed: ${escapeHtml(active.error || 'unknown error')}</div>`;
    } else if (active.status === 'skipped') {
      tabBody = `
        <div class="reasoning-tab-verdict verdict-skipped">SKIPPED</div>
        <div class="reasoning-text reasoning-text-skipped">${escapeHtml(active.skipReason || 'No reason given')}</div>
      `;
    } else {
      const verdict = active.shouldHide ? 'HIDE' : 'KEEP';
      const verdictClass = active.shouldHide ? 'verdict-hide' : 'verdict-keep';
      tabBody = `
        <div class="reasoning-tab-verdict ${verdictClass}">${verdict}</div>
        <div class="reasoning-text">${escapeHtml(cleanReasoning(active.reasoning ?? '') ?? '')}</div>
      `;
    }

    bodyHtml = `
      <div class="reasoning-tabs">${tabsHtml}</div>
      <div class="reasoning-tab-body">${tabBody}</div>
    `;
  } else {
    // Fallback: single-reason render for cache hits / no-rules / disabled.
    const reasoning = stored?.reasoning ?? 'Post not yet evaluated. It may be queued or no filter rules are set.';
    bodyHtml = `<div class="reasoning-text">${escapeHtml(cleanReasoning(reasoning) ?? '')}</div>`;
  }

  // Surface the adapter's structural detection (what the deterministic
  // repost/quote/video filters key on) so it can be eyeballed per tweet.
  const flags = [
    ...(content.isRepost ? ['Repost'] : []),
    ...(content.quote ? ['Quote'] : []),
    ...(content.hasVideo ? ['Video'] : []),
  ];
  const flagsHtml = flags.map(f => `<span class="reasoning-flag">${f}</span>`).join('');

  popup.replaceChildren(parseHTML(`
    <div class="reasoning-header">
      <span class="reasoning-header-left">
        <span class="reasoning-status ${statusClass}">${statusText}</span>
        ${flagsHtml}
      </span>
      <button class="reasoning-close">&times;</button>
    </div>
    ${bodyHtml}
    <div class="reasoning-post">${escapeHtml(content.text.substring(0, 100))}${content.text.length > 100 ? '...' : ''}</div>
    ${rawResponseSection}
    <button class="reasoning-reeval-btn">${stored ? 'Re-evaluate' : 'Evaluate Now'}</button>
    <button class="reasoning-suggest-btn">Why is this annoying?</button>
    <div class="reasoning-suggestions"></div>
  `));

  popup.style.left = `${x}px`;
  popup.style.top = `${y}px`;

  document.body.appendChild(popup);
  activePopup = popup;
  activePopupArticle = article;

  popup.querySelector('.reasoning-close')!.addEventListener('click', hideReasoningPopup);

  popup.querySelectorAll<HTMLButtonElement>('.reasoning-tab').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const name = btn.dataset.detector;
      if (!name || name === activePopupTab) return;
      activePopupTab = name;
      refreshActivePopupIfFor(article);
    });
  });

  popup.querySelector('.reasoning-reeval-btn')!.addEventListener('click', () => {
    (async () => {
      hideReasoningPopup();
      try {
        await _deps.reEvaluateSinglePost(article);
      } catch (err) {
        console.error('[Bouncer] Re-evaluate error:', err);
      }
    })().catch(err => console.error('[UI] reeval handler failed:', err));
  });

  // Suggest annoying reasons button handler
  popup.querySelector('.reasoning-suggest-btn')!.addEventListener('click', (e) => {
    (async () => {
      // Gate the backend request behind sign-in / trial state, same as the
      // trash-can button. iOS is auto-authenticated via App Check.
      if (!_deps.IS_IOS) {
        if (!isAuthenticated) { showSignInPopup('signin'); return; }
        if (guestLimitReached) { showSignInPopup('guestLimit'); return; }
      }
      const btn = e.currentTarget as HTMLButtonElement;
      const suggestionsDiv = popup.querySelector('.reasoning-suggestions')!;
      btn.disabled = true;
      btn.textContent = 'Thinking...';
      suggestionsDiv.replaceChildren();
      try {
        const response: { reasons?: string[] } | undefined = await chrome.runtime.sendMessage({
          type: 'suggestAnnoyingReasons',
          post: content.text,
          imageUrls: content.imageUrls || [],
          siteId: _deps.adapter.siteId
        });
        if (response?.reasons?.length) {
          btn.style.display = 'none';
          suggestionsDiv.replaceChildren(parseHTML(response.reasons.map(r =>
            `<button class="reasoning-suggestion-chip">${escapeHtml(r)}</button>`
          ).join('')));
          suggestionsDiv.querySelectorAll('.reasoning-suggestion-chip').forEach(chip => {
            chip.addEventListener('click', () => {
              const phrase = chip.textContent ?? '';
              addFilterPhrase(phrase).catch(err => console.error('[UI] addFilterPhrase failed:', err));
              chip.classList.add('suggestion-added');
              chip.textContent = `+ ${phrase}`;
              (chip as HTMLButtonElement).disabled = true;
            });
          });
        } else {
          btn.textContent = 'No suggestions';
          btn.disabled = true;
        }
      } catch (err) {
        console.error('[Bouncer] Suggest reasons error:', err);
        btn.textContent = 'Error - try again';
        btn.disabled = false;
      }
    })().catch(err => console.error('[UI] suggest handler failed:', err));
  });

  const rect = popup.getBoundingClientRect();
  if (rect.right > window.innerWidth) {
    popup.style.left = `${window.innerWidth - rect.width - 10}px`;
  }
  if (rect.bottom > window.innerHeight) {
    popup.style.top = `${window.innerHeight - rect.height - 10}px`;
  }

  setTimeout(() => {
    document.addEventListener('click', handleOutsideClick);
  }, 0);
}

export function hideReasoningPopup() {
  if (activePopup) {
    activePopup.remove();
    activePopup = null;
  }
  activePopupArticle = null;
  document.removeEventListener('click', handleOutsideClick);
}

// ---- Per-detector state for the tabbed popup ----------------------------
//
// Each evaluated post gets a small map of detector name → state. The popup
// renders one tab per detector and reads each tab's content from this map.
// Posts that don't go through the multi-detector pipeline (cache hits, the
// "no filter rules" early return, etc.) won't have an entry here, and the
// popup falls back to the legacy single-reason rendering.

interface DetectorPopupState {
  status: 'pending' | 'success' | 'error' | 'skipped';
  shouldHide?: boolean;
  reasoning?: string;
  category?: string | null;
  error?: string;
  skipReason?: string;
}

interface DetectorPopupEntry {
  /** Ordered by priority: index 0 is the highest-priority detector. */
  names: string[];
  byName: Map<string, DetectorPopupState>;
}

const postDetectorStates = new WeakMap<HTMLElement, DetectorPopupEntry>();

export function initDetectorStates(article: HTMLElement, names: string[]) {
  if (names.length === 0) return;
  const byName = new Map<string, DetectorPopupState>();
  for (const name of names) byName.set(name, { status: 'pending' });
  postDetectorStates.set(article, { names: [...names], byName });
  refreshActivePopupIfFor(article);
}

export function updateDetectorState(
  article: HTMLElement,
  name: string,
  patch: Partial<DetectorPopupState> & { status: DetectorPopupState['status'] },
) {
  let entry = postDetectorStates.get(article);
  if (!entry) {
    // initDetectorStates wasn't called (e.g. message ordering). Synthesize.
    entry = { names: [name], byName: new Map([[name, { status: patch.status }]]) };
    postDetectorStates.set(article, entry);
  }
  if (!entry.byName.has(name)) {
    entry.names.push(name);
    entry.byName.set(name, { status: patch.status });
  }
  Object.assign(entry.byName.get(name)!, patch);
  refreshActivePopupIfFor(article);
}

function refreshActivePopupIfFor(article: HTMLElement) {
  if (!activePopup || activePopupArticle !== article) return;
  const x = parseFloat(activePopup.style.left) || 0;
  const y = parseFloat(activePopup.style.top) || 0;
  showReasoningPopup(article, x, y);
}

// Display label for a detector tab. Falls back to the raw name for
// future detectors without an entry here.
function detectorLabel(name: string): string {
  switch (name) {
    case 'filter': return 'Filter';
    case 'aiText': return 'AI text';
    case 'aiImage': return 'AI image';
    default: return name;
  }
}

function handleOutsideClick(e: MouseEvent) {
  if (activePopup && !activePopup.contains(e.target as Node)) {
    hideReasoningPopup();
  }
}

// ==================== Toasts ====================

function getToastContainer() {
  if (!toastContainer || !document.body.contains(toastContainer)) {
    toastContainer = document.createElement('div');
    toastContainer.className = 'post-filter-toast-container';
    document.body.appendChild(toastContainer);
  }
  return toastContainer;
}

function dismissToast(toast: HTMLElement) {
  if (!toast || !toast.parentNode) return;
  toast.classList.remove('toast-visible');
  toast.classList.add('toast-hiding');
  setTimeout(() => {
    if (toast.parentNode) {
      toast.parentNode.removeChild(toast);
    }
  }, 300);
}

export function showApiKeyWarning() {
  if (apiKeyWarningShown) return;
  apiKeyWarningShown = true;

  const container = getToastContainer();
  const toast = document.createElement('div');
  toast.className = 'post-filter-toast post-filter-warning';
  toast.replaceChildren(parseHTML(`
    <div class="toast-header">
      <span class="toast-title">Feed Filter</span>
      <button class="toast-close">&times;</button>
    </div>
    <div class="toast-content">No API key configured. Click the extension icon to add your Claude API key.</div>
  `));
  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('toast-visible'));
  toast.querySelector('.toast-close')!.addEventListener('click', () => dismissToast(toast));
}

function showCategoryLimitWarning() {
  // Show warning in all filter box containers
  const containers = [filterPhrasesContainer, bottomFilterContainer, mobileFilterContainer].filter(Boolean) as HTMLElement[];
  for (const container of containers) {
    // Don't add duplicate warnings
    if (container.querySelector('.ff-category-limit-warning')) continue;
    const warning = document.createElement('div');
    warning.className = 'ff-category-limit-warning';
    warning.textContent = 'You have too many filter categories - please remove some before adding more';
    const actionsRow = container.querySelector('.filter-phrases-actions');
    if (actionsRow) {
      actionsRow.parentNode!.insertBefore(warning, actionsRow);
    }
    // Remove when user types or clicks elsewhere
    const input = container.querySelector<HTMLTextAreaElement>('.filter-phrases-input');
    if (input) {
      const dismiss = () => {
        warning.remove();
        input.removeEventListener('input', dismiss);
        input.removeEventListener('blur', dismiss);
      };
      input.addEventListener('input', dismiss);
      input.addEventListener('blur', dismiss);
    }
  }
}

// ==================== Context Menu ====================

// Runtime "Debug mode" setting (Android settings sheet). The native toggle
// mirrors it into the `debugMode` storage key via __ff_setStorage, the same
// path filterReplies takes; the onChanged listener applies flips live so
// posts already on screen gain/lose the long-press without a reload.
let debugModeSetting = false;
let debugModeWatcherInstalled = false;
function watchDebugModeSetting() {
  if (debugModeWatcherInstalled) return;
  debugModeWatcherInstalled = true;
  getStorage(['debugMode']).then((data) => {
    debugModeSetting = data.debugMode === true;
  }).catch(err => console.error('[UI] Failed to load debugMode:', err));
  chrome.storage.onChanged.addListener((changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    if (areaName !== 'local' || !changes.debugMode) return;
    debugModeSetting = changes.debugMode.newValue === true;
  });
}

export function addContextMenuHandler(article: HTMLElement) {
  const openPopup = (x: number, y: number) => {
    (async () => {
      await fetchReasoningIfNeeded(article);
      showReasoningPopup(article, x, y);
    })().catch(err => console.error('[UI] getReasoning handler failed:', err));
  };

  // Desktop: ctrl+right-click. Adapters can widen the hit area to the
  // post's padded wrapper (x-web insets the <article> inside it).
  const menuTarget = _deps.adapter.getContextMenuTarget?.(article) ?? article;
  menuTarget.addEventListener('contextmenu', (e) => {
    if (!e.ctrlKey) {
      return;
    }

    e.preventDefault();
    // A widened target (x-web) also hosts X's own media context menu, which
    // React opens from the root after us; don't let it stack on our popup.
    if (menuTarget !== article) e.stopPropagation();
    openPopup(e.clientX, e.clientY);
  });

  // iOS: press-and-hold (~500ms) on the post brings up the same popup. The
  // ctrlKey path doesn't apply on touch, so we detect a stationary single-
  // finger touch here and trigger once the timer fires. We swallow the
  // following `click`, `contextmenu`, and `touchend` so the system callout
  // doesn't appear and Twitter doesn't navigate to the post.
  //
  // On Android (both build types — debug APKs embed the same prod bundle as
  // release, so IS_DEV_BUILD is always false there) this is driven entirely
  // by the settings sheet's "Debug mode" toggle (debugModeSetting). iOS has
  // no such toggle; its dev bundles (Xcode Debug builds the extension with
  // --dev) enable it via IS_DEV_BUILD. Checked per-press rather than at
  // registration so the toggle takes effect without a reload; while off, no
  // timer ever starts and every handler below is a no-op.
  const isDebugNativeShell = () => IS_DEV_BUILD || debugModeSetting;
  if (_deps.IS_IOS) {
    watchDebugModeSetting();
    const LONG_PRESS_MS = 500;
    const MOVE_TOLERANCE_PX = 10;
    let pressTimer: number | null = null;
    let startX = 0;
    let startY = 0;
    let triggered = false;

    const cancelTimer = () => {
      if (pressTimer !== null) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
    };

    article.addEventListener('touchstart', (e: TouchEvent) => {
      if (!isDebugNativeShell()) return;
      if (e.touches.length !== 1) {
        cancelTimer();
        triggered = false;
        return;
      }
      const t = e.touches[0];
      startX = t.clientX;
      startY = t.clientY;
      triggered = false;
      cancelTimer();
      pressTimer = window.setTimeout(() => {
        pressTimer = null;
        triggered = true;
        openPopup(startX, startY);
      }, LONG_PRESS_MS);
    }, { passive: true });

    article.addEventListener('touchmove', (e: TouchEvent) => {
      if (pressTimer === null) return;
      const t = e.touches[0];
      if (Math.hypot(t.clientX - startX, t.clientY - startY) > MOVE_TOLERANCE_PX) {
        cancelTimer();
      }
    }, { passive: true });

    article.addEventListener('touchend', (e: TouchEvent) => {
      cancelTimer();
      if (triggered) e.preventDefault();
    });

    article.addEventListener('touchcancel', () => {
      cancelTimer();
      triggered = false;
    });

    // Suppress the click that fires after touchend when long-press triggered,
    // so Twitter doesn't navigate to the post detail page.
    article.addEventListener('click', (e) => {
      if (triggered) {
        e.preventDefault();
        e.stopPropagation();
        triggered = false;
      }
    }, true);

    // Also block the iOS system callout menu if the WebView fires it.
    article.addEventListener('contextmenu', (e) => {
      if (triggered || pressTimer !== null) e.preventDefault();
    });
  }
}

async function fetchReasoningIfNeeded(article: HTMLElement) {
  if (_deps.postReasonings.has(article)) return;

  const content = _deps.extractPostContent(article);
  const hasContent = content.text.trim() || (content.imageUrls && content.imageUrls.length > 0);
  if (!hasContent) return;

  try {
    let response: { found?: boolean; shouldHide?: boolean; reasoning?: string; rawResponse?: string } | undefined = await chrome.runtime.sendMessage({
      type: 'getReasoning',
      post: formatPostForEvaluation(content),
      imageUrls: content.imageUrls || [],
      postUrl: content.postUrl || null,
      siteId: _deps.adapter.siteId
    });

    // If not found, try with plain text (DOM re-renders may change HTML but not text)
    if (!response?.found && content.text) {
      response = await chrome.runtime.sendMessage({
        type: 'getReasoning',
        post: content.text,
        imageUrls: content.imageUrls || [],
        postUrl: content.postUrl || null,
        siteId: _deps.adapter.siteId
      });
    }

    if (response && response.found) {
      _deps.postReasonings.set(article, {
        shouldHide: response.shouldHide ?? false,
        reasoning: response.reasoning ?? '',
        rawResponse: response.rawResponse ?? null
      });
    }
  } catch (err) {
    console.debug('Failed to get reasoning:', err);
  }
}

// ==================== DOM Mutation Handler ====================

// ==================== Why Annoying Button ====================

const DEBUG = false;

// Bouncing a reply while the "filter replies" setting is off would be a
// no-op — reply evaluation is skipped entirely on permalink pages — so
// flip the setting on before the new phrase triggers re-evaluation.
async function ensureFilterRepliesEnabled(article: HTMLElement) {
  if (!_deps.adapter.isPermalinkView() || _deps.adapter.isMainPost(article)) return;
  const { filterReplies } = await getStorage(['filterReplies']);
  if (filterReplies === false) {
    await setStorage({ filterReplies: true });
  }
}

// Append the "Quote tweet" toggle row to the bottom of the why-annoying
// tooltip — X only: the bounce-quote flow drives X's composer, and without
// the row applyBounceAction never quotes. Not on an injected Bluesky post,
// which X can't quote.
function appendQuoteToggleRow(tooltip: HTMLElement, article: HTMLElement): void {
  if (_deps.adapter.siteId !== 'twitter') return;
  if (injectedPostSource(article) === 'bluesky') return;
  tooltip.appendChild(buildQuoteToggleRow());
}

// Build the "Quote tweet" toggle row. State is persisted under
// `bounceQuoteEnabled` (default false).
function buildQuoteToggleRow(): HTMLElement {
  const row = document.createElement('label');
  row.className = 'ff-bounce-quote-row';

  const input = document.createElement('input');
  input.type = 'checkbox';
  input.className = 'ff-bounce-quote-toggle';
  input.checked = false; // default; corrected by storage read below

  const text = document.createElement('span');
  text.textContent = 'Quote tweet';

  row.appendChild(input);
  row.appendChild(text);

  getStorage(['bounceQuoteEnabled']).then(data => {
    input.checked = data.bounceQuoteEnabled === true;
  }).catch(err => console.error('[UI] Failed to load bounceQuoteEnabled:', err));

  input.addEventListener('click', e => e.stopPropagation());
  input.addEventListener('change', () => {
    chrome.storage.local.set({ bounceQuoteEnabled: input.checked })
      .catch(err => console.error('[UI] Failed to save bounceQuoteEnabled:', err));
  });

  return row;
}

// Add inline "why annoying" button next to Share post button
/** Fired on a Bounce button to activate it without a DOM click. Must match
 *  the literal in adapters that dispatch it (adapters are standalone
 *  bundles and can't import this). */
export const BOUNCE_ACTIVATE_EVENT = 'ff-bounce-activate';

export function addWhyAnnoyingButton(article: HTMLElement) {
  if (!_deps.adapter.getShareButton(article)) {
    return;
  }
  // Don't add twice
  if (article.querySelector('.ff-why-annoying-btn')) {
    return;
  }

  const btn = document.createElement('div');
  btn.className = 'ff-why-annoying-btn';
  btn.setAttribute('role', 'button');
  btn.title = 'Bounce this tweet';
  btn.replaceChildren(parseHTML(`<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M5 6v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V6"/><line x1="10" y1="10" x2="10" y2="17"/><line x1="14" y1="10" x2="14" y2="17"/></svg>`));

  _deps.adapter.insertActionButton(article, btn);

  // Track tooltip reference on the button element
  let btnTooltip: HTMLElement | null = null;

  // Also answers BOUNCE_ACTIVATE_EVENT: an adapter that must swallow the real
  // click before the page sees it (Facebook's mobile renderer routes taps in
  // the capture phase) activates the button through that event instead.
  const onActivate = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();

    // Gate the backend request behind sign-in / trial state.
    // iOS: App Check provides auth automatically — no Google sign-in needed.
    if (!_deps.IS_IOS) {
      // Never signed in (no Google/Apple, no guest trial) → full sign-in popup.
      if (!isAuthenticated) {
        showSignInPopup('signin');
        return;
      }
      // Anonymous guest who has used up the trial → sign-in-only popup.
      if (guestLimitReached) {
        showSignInPopup('guestLimit');
        return;
      }
    }

    // If tooltip already open on this button, close it
    if (btnTooltip && btnTooltip.isConnected) {
      btnTooltip.remove();
      btnTooltip = null;
      return;
    }

    // Close any other open tooltips
    document.querySelectorAll('.ff-annoying-tooltip').forEach(t => t.remove());

    const content = _deps.extractPostContent(article);

    // Create tooltip — append to body with fixed positioning so it escapes
    // any overflow:hidden ancestors in Twitter's DOM
    const tooltip = document.createElement('div');
    tooltip.className = 'ff-annoying-tooltip';
    document.body.appendChild(tooltip);
    btnTooltip = tooltip;

    // Position the tooltip above the button
    const positionTooltip = () => {
      const btnRect = btn.getBoundingClientRect();
      const viewportW = document.documentElement.clientWidth;
      const edgeMargin = 8;
      const tipW = tooltip.offsetWidth;
      tooltip.style.position = 'fixed';
      // Horizontal: three-way fit check.
      //  1. Right-align (default): tooltip extends leftward from btn.right.
      //  2. Left-align: tooltip extends rightward from btn.left (used when the
      //     button is close to the left edge — common on narrow YouTube mobile).
      //  3. Center-align: neither directional placement fits; clamp the tooltip
      //     into the viewport and slide the notch inline so it still points at
      //     the button.
      tooltip.style.left = '';
      tooltip.style.right = '';
      tooltip.classList.remove('ff-annoying-tooltip--align-left');
      tooltip.classList.remove('ff-annoying-tooltip--align-center');
      tooltip.style.removeProperty('--ff-notch-x');
      const fitsRightAligned = btnRect.right - tipW >= edgeMargin;
      const fitsLeftAligned = btnRect.left + tipW <= viewportW - edgeMargin;
      if (fitsRightAligned) {
        tooltip.style.right = `${viewportW - btnRect.right}px`;
      } else if (fitsLeftAligned) {
        tooltip.style.left = `${Math.max(edgeMargin, btnRect.left)}px`;
        tooltip.classList.add('ff-annoying-tooltip--align-left');
      } else {
        const btnCenterX = btnRect.left + btnRect.width / 2;
        const idealLeft = btnCenterX - tipW / 2;
        const clampedLeft = Math.min(
          Math.max(edgeMargin, idealLeft),
          viewportW - edgeMargin - tipW,
        );
        tooltip.style.left = `${clampedLeft}px`;
        tooltip.classList.add('ff-annoying-tooltip--align-center');
        // Notch x measured from tooltip's own left edge; center of the 10px
        // notch lands on btnCenterX in viewport coords. Clamp inside the
        // rounded corners so the notch never draws into the border-radius arc.
        const notchInset = 12;
        const rawNotchX = btnCenterX - clampedLeft - 5;
        const notchX = Math.min(
          Math.max(notchInset, rawNotchX),
          tipW - notchInset - 10,
        );
        tooltip.style.setProperty('--ff-notch-x', `${notchX}px`);
      }
      // Place above the button; if clipped, place below
      tooltip.style.bottom = '';
      tooltip.style.top = '';
      const tentativeTop = btnRect.top - tooltip.offsetHeight - 8;
      if (tentativeTop < 0) {
        tooltip.style.top = `${btnRect.bottom + 8}px`;
        tooltip.classList.add('ff-annoying-tooltip--flipped');
      } else {
        tooltip.style.bottom = `${window.innerHeight - btnRect.top + 8}px`;
        tooltip.classList.remove('ff-annoying-tooltip--flipped');
      }
    };
    requestAnimationFrame(positionTooltip);

    // Reposition on scroll; dismiss if button leaves viewport
    const onScroll = () => {
      if (!tooltip.isConnected) {
        window.removeEventListener('scroll', onScroll, true);
        return;
      }
      const btnRect = btn.getBoundingClientRect();
      if (btnRect.bottom < 0 || btnRect.top > window.innerHeight) {
        tooltip.remove();
        window.removeEventListener('scroll', onScroll, true);
        return;
      }
      positionTooltip();
    };
    window.addEventListener('scroll', onScroll, true);

    // Use prefetched result if available, otherwise fire a new request
    let cachedPromise = annoyingReasonsCache.get(article);
    if (!cachedPromise) {
      cachedPromise = chrome.runtime.sendMessage({
        type: 'suggestAnnoyingReasons',
        post: content.text,
        imageUrls: content.imageUrls || [],
        siteId: _deps.adapter.siteId
      });
      annoyingReasonsCache.set(article, cachedPromise);
    }

    (async () => {
    // Check if the promise is already resolved (settled) by racing with an instant resolve
    let response: { reasons: string[]; hadImages?: boolean } | null = null;
    const settled = await Promise.race([
      cachedPromise.then((r: { reasons: string[]; hadImages?: boolean }) => { response = r; return 'done' as const; }),
      Promise.resolve('pending' as const)
    ]);
    const alreadyDone = settled === 'done';

    if (!alreadyDone) {
      // Still loading — show spinner while we wait
      tooltip.replaceChildren(parseHTML(`<div class="ff-annoying-spinner"><div class="ff-spinner-dot"></div><div class="ff-spinner-dot"></div><div class="ff-spinner-dot"></div></div><span class="ff-annoying-thinking">Diagnosing annoyances</span><div class="ff-progress-bar"><div class="ff-progress-track"><div class="ff-progress-fill" data-stage="0"></div></div></div><a href="#" class="ff-missed-link">This should already be filtered</a>`));
      appendQuoteToggleRow(tooltip, article);

      const progressListener = (message: { type: string; verified: number }) => {
        if (message.type === 'annoyingProgress') {
          const fill = tooltip.querySelector<HTMLElement>('.ff-progress-fill');
          if (fill) {
            const stage = Math.min(message.verified, 3);
            fill.dataset.stage = String(stage);
            fill.style.width = `${(stage / 3) * 100}%`;
          }
        }
      };
      chrome.runtime.onMessage.addListener(progressListener);

      const cleanupProgress = () => {
        chrome.runtime.onMessage.removeListener(progressListener);
      };

      tooltip.querySelector('.ff-missed-link')!.addEventListener('click', (linkEvent) => {
        linkEvent.preventDefault();
        linkEvent.stopPropagation();
        sendMissedFeedback(article, content);
        applyBounceAction({
          article, content, tooltip,
          phrase: null,
          reasoning: 'User reported: should have been filtered',
        }).catch(err => console.error('[Bouncer] missed flow error:', err));
      });
      try {
        response = await cachedPromise;
      } catch (err) {
        console.error('[Bouncer] Why annoying error:', err);
        cleanupProgress();
        tooltip.replaceChildren(parseHTML('<span class="ff-annoying-empty">Error - try again</span>'));
        annoyingReasonsCache.delete(article);
        return;
      }
      cleanupProgress();
    }

    // Render results
    tooltip.replaceChildren();
    if (response && response.reasons?.length) {
      const resp = response;
      const label = document.createElement('span');
      label.className = 'ff-annoying-label';
      label.textContent = 'Block this due to:';
      tooltip.appendChild(label);
      resp.reasons.forEach(r => {
        const chip = document.createElement('button');
        chip.className = 'ff-annoying-chip';
        chip.textContent = r;
        if (DEBUG) {
          const imgBadge = document.createElement('span');
          imgBadge.className = 'ff-img-badge';
          imgBadge.textContent = resp.hadImages ? '[img]' : '[txt]';
          chip.appendChild(imgBadge);
        }
        chip.addEventListener('click', (ce) => {
          ce.stopPropagation();
          // Bouncing a reply is a no-op while "filter replies" is off —
          // flip it on before the bounce triggers re-evaluation.
          ensureFilterRepliesEnabled(article)
            .then(() => applyBounceAction({
              article, content, tooltip,
              phrase: r,
              reasoning: `User blocked: ${r}`,
            }))
            .catch(err => console.error('[Bouncer] chip click flow error:', err));
        });
        tooltip.appendChild(chip);
      });

      // "Something else" custom input
      const customWrapper = document.createElement('div');
      customWrapper.className = 'ff-annoying-custom-wrapper';

      const customInput = document.createElement('input');
      customInput.type = 'text';
      customInput.className = 'ff-annoying-custom-input';
      customInput.placeholder = 'something else';

      const sendBtn = document.createElement('button');
      sendBtn.className = 'ff-annoying-send-btn';
      sendBtn.replaceChildren(parseHTML('<svg viewBox="0 0 24 24"><path d="M3 12h18M21 12l-6-6M21 12l-6 6" stroke="#fff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>'));

      const submitCustomInput = () => {
        const value = customInput.value.trim();
        if (!value) return;
        ensureFilterRepliesEnabled(article)
          .then(() => applyBounceAction({
            article, content, tooltip,
            phrase: value,
            reasoning: `User blocked: ${value}`,
          }))
          .catch(err => console.error('[Bouncer] custom-input flow error:', err));
      };

      customInput.addEventListener('click', (e) => e.stopPropagation());
      customInput.addEventListener('input', () => {
        customWrapper.classList.toggle('has-text', customInput.value.length > 0);
      });
      customInput.addEventListener('keydown', (ke) => {
        if (ke.key === 'Enter') {
          ke.stopPropagation();
          submitCustomInput();
        }
      });
      sendBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        submitCustomInput();
      });

      customWrapper.appendChild(customInput);
      customWrapper.appendChild(sendBtn);
      tooltip.appendChild(customWrapper);
    } else {
      tooltip.replaceChildren(parseHTML('<span class="ff-annoying-empty">No suggestions</span>'));
    }
      // "Should have been filtered" link
      const missedLink = document.createElement('a');
      missedLink.className = 'ff-missed-link';
      missedLink.textContent = 'This should already be filtered';
      missedLink.href = '#';
      missedLink.addEventListener('click', (linkEvent) => {
        linkEvent.preventDefault();
        linkEvent.stopPropagation();
        sendMissedFeedback(article, content);
        applyBounceAction({
          article, content, tooltip,
          phrase: null,
          reasoning: 'User reported: should have been filtered',
        }).catch(err => console.error('[Bouncer] missed flow error:', err));
      });
      tooltip.appendChild(missedLink);
      appendQuoteToggleRow(tooltip, article);

    // Reposition after content change (height may differ from spinner)
    requestAnimationFrame(positionTooltip);
    })().catch(err => console.error('[UI] annoying reasons tooltip failed:', err));
  };
  btn.addEventListener('click', onActivate);
  btn.addEventListener(BOUNCE_ACTIVATE_EVENT, onActivate);

  // Outside-click tooltip dismissal is handled by a single module-level
  // listener registered via setupAnnoyingTooltipCloser — do NOT register a
  // per-button document listener here (it would accumulate one per post and
  // fire for every click on the page).
}

// Close any open .ff-annoying-tooltip when the user clicks outside of its
// button and the tooltip itself. Registered once per page from initUI.
// On iOS, use capture phase to swallow the dismissing click so the tap only
// closes the tooltip and doesn't also activate the thing it landed on.
export function setupAnnoyingTooltipCloser() {
  document.addEventListener('click', (e) => {
    const target = e.target as Node;
    // If the click is on any why-annoying button, let that button's own
    // click handler manage the tooltip. Skip.
    if (target instanceof Element && target.closest('.ff-why-annoying-btn')) return;
    const tooltips = document.querySelectorAll('.ff-annoying-tooltip');
    if (tooltips.length === 0) return;
    let removedAny = false;
    tooltips.forEach((t) => {
      if (!t.contains(target)) {
        t.remove();
        removedAny = true;
      }
    });
    if (removedAny && _deps.IS_IOS) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}

// Hide bouncer sidebar when Twitter's search suggestions menu is open (so it doesn't cover the dropdown)
export function setupSearchBarHide() {
  new MutationObserver(() => {
    const form = _deps.adapter.getSearchForm();
    const secondChild = form?.children[1];
    const menuOpen = secondChild && secondChild.innerHTML.trim() !== '';
    if (filterPhrasesContainer) {
      filterPhrasesContainer.style.display = menuOpen ? 'none' : '';
    }
  }).observe(document.body, { childList: true, subtree: true });
}

export function handleDOMMutation() {
  if (renderedPauseScope !== null && renderedPauseScope !== currentPauseScope()
      && _deps.adapter.shouldProcessCurrentPage()) {
    void syncPausedClassToPage();
  }
  // Check if containers were disconnected
  if (filterPhrasesContainer && !filterPhrasesContainer.isConnected) {
    filterPhrasesContainer = null;
    filteredTabActive = false;
  }
  if (bottomFilterContainer && !bottomFilterContainer.isConnected) {
    bottomFilterContainer = null;
    bottomFilterExpanded = true;
  }
  if (mobileFilterContainer && !mobileFilterContainer.isConnected) {
    mobileFilterContainer = null;
  }
  if (_deps.adapter.filterBoxPlacement === 'banner') {
    if (!filterPhrasesContainer) {
      injectBannerFilterBox();
    } else {
      updateBannerFilterVisibility();
    }
    return;
  }
  // Inject filter phrases input if not present
  if (!filterPhrasesContainer && document.querySelector(_deps.adapter.selectors.sidebar)) {
    injectFilterPhrasesInput();
  } else {
    updateSidebarFilterVisibility();
  }
  // Inject bottom filter box if not present
  if (!bottomFilterContainer) {
    injectBottomFilterBox();
  } else {
    updateBottomFilterVisibility();
  }
  // Inject mobile filter box if not present
  if (!mobileFilterContainer && document.querySelector(_deps.adapter.selectors.nav)) {
    injectMobileFilterBox();
  } else {
    updateMobileFilterVisibility();
  }
}
