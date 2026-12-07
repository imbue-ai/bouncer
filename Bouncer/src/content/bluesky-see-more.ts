// "See more <topic>" on X: Bluesky and/or X posts about the user's topics
// (the popup's "Draw from" setting; X posts come from the backend's xstream),
// rendered to look like tweets (Bluesky ones with a small Bluesky badge) and
// slotted into the home
// timeline.
//
// Placement: X's timeline is a virtualized list of absolutely-positioned
// cellInnerDiv nodes, so a sibling node would overlap its neighbours. Instead
// each injected post is appended INSIDE a real tweet's cell, below the tweet —
// X measures cells with a ResizeObserver, so the list makes room for it.
// Every Nth timeline tweet hosts one. The host's tweet URL maps to the
// injected post, so a cell that X unmounts and later remounts (scrolling
// back up) gets the same post again, and a cell X recycles for a different
// tweet drops it.
//
// The injected node is deliberately not an article[data-testid="tweet"], so
// the post observer, extractors and hidePost never mistake it for a tweet.
// Candidates are screened against the user's hide filters by sending them
// through the normal evaluatePost pipeline before they're shown.

import type Hls from 'hls.js';
import type { Loader, LoaderCallbacks, LoaderContext, LoaderStats } from 'hls.js';
import type { PlatformAdapter, PipelineResponse, PostContent } from '../types';
import { filteringPausedKeyFor, getDescriptions, getFilteringPaused, getStorage, setStorage } from '../shared/storage';
import { findStructuralMatch } from '../shared/structural-filters';
import { formatPostForEvaluation } from '../shared/utils';
import {
  SEE_MORE_TOPICS_KEY, SEE_MORE_EVERY_KEY, SEE_MORE_SEEN_KEY, MAX_SEE_MORE_TOPICS, mergeSeenUris, MAX_SEE_MORE_TOPIC_LENGTH, clampSeeMoreEvery, formatCount, formatRelativeTime, normalizeTopic,
  SEE_MORE_SOURCE_KEY, SEE_MORE_SHOW_NSFW_KEY, buildSeenFilter, clampSeeMoreSource, seeMoreSources, roundRobin,
  type BskyFeedPost, type BskyQuotedPost, type BskySearchResult, type SeeMoreSource,
} from '../shared/bluesky';
import {
  SEE_MORE_PACING_KEY, decayBoost, dwellRate, emptyPacing, engagementFromDwell, meanOf, median, nextGap, parsePacing,
  rankTopics, recordOutcome, targetShare, type PacingState,
} from '../shared/see-more-pacing';
import { currentPauseScope, showNsfwPrompt } from './ui';

const READY_TARGET = 5;          // screened posts to keep on hand per topic
// Every topic gets at least MIN_TOPIC_SHARE, and none more than
// MAX_TOPIC_SHARE, of the last RECENT_TOPICS_WINDOW posts whenever it (or
// another topic) has one ready, so the learned scores choose among topics
// without a favorite (or a pair of them) taking over the timeline.
const MIN_TOPIC_SHARE = 0.1;
const MAX_TOPIC_SHARE = 0.7;
const RECENT_TOPICS_WINDOW = 10;
const HIDE_CHECK_CONCURRENCY = 4; // candidates screened against hide filters at once
const MAX_CHECKS_IN_FLIGHT = 8;   // per topic, counting slow ones left running
// A batch's stragglers are left running after this, so one slow filter
// check (a post the backend can't judge, which only ends at the timeout)
// doesn't hold up the posts behind it.
const STRAGGLER_WAIT_MS = 5000;
const SWEEP_INTERVAL_MS = 1500;
// Long enough for a local model, which serves on-screen tweets first and
// gets to candidates (not on screen yet) in its gaps.
const FILTER_CHECK_TIMEOUT_MS = 60000;

const SEARCH_RETRY_MS = 60000;
// A filter check that gets no verdict (rate limit, backend error, timeout,
// local model not ready) sends the post to the back of the queue (dropped
// the second time). HIDE_CHECK_CONCURRENCY of them in a row pause the topic
// this long, so a failing filter backend isn't answered with more searches
// and checks.
const SCREEN_RETRY_MS = 30000;
// The backend has nothing left on a topic the user hasn't seen: look again
// once new posts have had time to arrive.
const EXHAUSTED_RETRY_MS = 5 * 60000;
// Hard cap on searches per tab, well under the backend's 60/min per user,
// so no loop (a bug, or a topic where almost nothing passes) can reach it.
const MAX_SEARCHES_PER_MINUTE = 30;
const searchTimes: number[] = [];
const INJECTED_CLASS = 'bsky-x-post';

interface TopicPool {
  ready: BskyFeedPost[];
  unchecked: BskyFeedPost[];
  busy: boolean;
  /** Filter checks running, including stragglers the refill moved past. */
  checking: number;
  /** Checks in a row that got no verdict. */
  noVerdicts: number;
  /** Don't search again before this time: after a failed search, or once the
   *  backend has run out of posts on the topic. */
  retryAt: number;
}

let adapter: PlatformAdapter;
let topics: string[] = [];
const pools = new Map<string, TopicPool>();
// Posts handed to the timeline in this page load (shown, or waiting for
// their host tweet), so none is placed twice.
const seenUris = new Set<string>();
// Every post the backend has returned to this tab, recorded the moment the
// response arrives, before anything else looks at it. It goes in the seen
// filter, so the next search always differs from the last: searches have no
// cursor, and a post this tab received but then didn't show (hidden by the
// user's filters, NSFW, …) would otherwise come back on every search.
// Cleared, with the pools, when a setting that decides what's shown changes.
const returnedUris = new Set<string>();
// Posts the user has actually seen, in any tab and any earlier page load
// (SEE_MORE_SEEN_KEY). Candidates already in here are skipped.
const impressedUris = new Set<string>();
// Seen in this tab but not yet written to storage.
const pendingImpressions = new Set<string>();
// A post counts as seen once at least half of it has been on screen for this
// long — the usual definition of a feed impression. Fetched-but-never-shown
// posts are not marked, so they stay available.
const IMPRESSION_VISIBLE_RATIO = 0.5;
const IMPRESSION_DWELL_MS = 1000;
const IMPRESSION_FLUSH_MS = 5000;
let impressionObserver: IntersectionObserver | null = null;
const dwellTimers = new WeakMap<Element, ReturnType<typeof setTimeout>>();
// Observed post elements; sweep() unobserves the ones X or we have removed,
// since the observer would otherwise keep every discarded cell alive.
const observedRoots = new Set<HTMLElement>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
// Posts placed in the timeline, by slot (slotKey): normally under their host
// tweet; introducePost can also put one above it, so a host has up to two.
// A recycled cell re-renders them from here in the same spots.
const postBySlot = new Map<string, BskyFeedPost>();
// Posts of topics added from a feed check-in card (feed-checkin.ts), by the
// tweet the card hangs under, newest first: each went in right after the
// card, above everything already below it. Kept apart from postBySlot so they
// never take a slot's place, and put back in this order when X remounts the
// cell.
// Each remembers the order its topic was tapped in (`tap`), so a later tap's
// post sits above an earlier one's even when it loads first.
const cardPosts = new Map<string, Array<{ post: BskyFeedPost; tap: number }>>();
const CARD_POST_ATTR = 'cardPost';
let taps = 0;
type Slot = 'above' | 'below';
const slotKey = (hostKey: string, slot: Slot) => `${slot}:${hostKey}`;
// "Up to 1 in N posts" (the popup's frequency slider): the most the timeline
// gets. How much of that it actually gets is learned (see-more-pacing.ts).
let injectEvery = clampSeeMoreEvery(undefined);
// The popup's "Draw from" setting: Bluesky, X, or both.
let sourceSetting = clampSeeMoreSource(undefined);
// The popup's NSFW toggle; adult and graphic posts are skipped unless it's on.
let showNsfw = false;
const allowed = (post: BskyFeedPost) => showNsfw || !post.nsfw;
// A reply's parent counts as shown along with it: no second reply under the
// same parent, and no parent again as a post of its own.
const shownUris = (post: BskyFeedPost) => (post.parent ? [post.uri, post.parent.uri] : [post.uri]);
const alreadyShown = (post: BskyFeedPost) => shownUris(post).some(u => seenUris.has(u) || impressedUris.has(u));
const SOURCE_NAME: Record<SeeMoreSource, string> = { bluesky: 'Bluesky', x: 'X' };
// Tweets already counted toward the gap, so remounts and re-scrolls
// don't raise the injection rate.
const countedHostKeys = new Set<string>();
// Tweets still to count before the next one becomes due (nextSlotGap).
let gapRemaining = 0;
// Where posts go is decided as tweets render (every Nth one becomes due);
// which post goes there is decided late, once the tweet comes within
// FILL_AHEAD_MARGIN of the viewport. X renders well ahead of the screen, so
// deciding at render time locked in posts from the old topic mix (and left
// slots that came due before any post was ready empty) a screen or two
// ahead; filling late lets a just-added topic show up at the next slot.
const dueHosts = new Set<string>();
const FILL_AHEAD_MARGIN = '0px 0px 100% 0px';
let fillObserver: IntersectionObserver | null = null;
// Cells of due hosts being watched, and those currently within the margin.
const watchedCells = new Set<HTMLElement>();
const nearCells = new Set<HTMLElement>();

// ==================== Pacing (see-more-pacing.ts) ====================
//
// Engagement and topic scores, saved across page loads.
let pacing: PacingState = emptyPacing();
// A just-added topic lifts the rate toward the ceiling; fades per tweet.
let boost = 0;
// Tweets Bouncer hid since the last slot: each makes a later gap the
// ceiling's, so the posts fill in for what was filtered out first.
let hiddenCredits = 0;
const MAX_HIDDEN_CREDITS = 3;
const creditedHosts = new Set<string>();
// Recent tweets' dwellRate, the yardstick an injected post is judged by.
const tweetRates: number[] = [];
const MAX_TWEET_SAMPLES = 60;
const MIN_TWEET_SAMPLES = 5;
// Longer than this on screen: the user wasn't scrolling (stepped away, or
// opened something on top); says nothing about the post.
const MAX_DWELL_MS = 20000;
// Posts judged by dwell / by a click in this page load.
const dwellJudged = new Set<string>();
const clickJudged = new Set<string>();
// Two injected posts' edges no closer than this many viewports.
const MIN_POST_SPACING = 0.5;
const PACING_SAVE_MS = 5000;
let pacingSaveTimer: ReturnType<typeof setTimeout> | null = null;
let pacingObserver: IntersectionObserver | null = null;
const pacedEls = new Set<HTMLElement>();
const visibleSince = new WeakMap<Element, { at: number; height: number }>();
// Topics already known, so only ones added since count as new (boost).
let knownTopics: Set<string> | null = null;
// Topics just added in this tab: their chip pulses until the first post is
// ready, and that post is then slid into view (introducePost) instead of
// waiting for the user to scroll to the next slot.
const introTopics = new Set<string>();
// The feed check-in card a just-added topic was added from (feed-checkin.ts),
// and its tap number: its first post goes in right after the card
// (anchoredSlot), above earlier taps' posts.
const introAnchors = new Map<string, { card: HTMLElement; tap: number }>();
// Topics just added in this tab while NSFW posts were off: the first search
// for one that comes back with an NSFW post (dropped by `allowed`) asks
// whether to allow them (showNsfwPrompt), once per addition.
const askNsfwTopics = new Set<string>();
// The NSFW posts that search dropped, by topic, while the question is open:
// a Yes slides the first into view and queues the rest (introduceNsfw); a No
// drops them.
const heldNsfw = new Map<string, BskyFeedPost[]>();

/** After a Yes: the topic's held NSFW posts go in, the first slid into view
 *  (like a new topic's first post: only the structural phrases checked
 *  first, the rest screened in the pool). */
async function introduceNsfw(topic: string, posts: BskyFeedPost[]): Promise<void> {
  const pool = pools.get(topic);
  const fresh = posts.filter(p => !alreadyShown(p));
  if (!pool || !fresh.length) return;
  for (const p of fresh) returnedUris.add(p.uri);
  const [first, ...rest] = fresh;
  pool.unchecked.unshift(...rest);
  if (!await structurallyHidden(first) && pools.get(topic) === pool) {
    pool.ready.unshift(first);
    if (!introducePost(topic)) scheduleFillNear();
  }
  void refill(topic);
}
// Told whenever a topic starts or stops loading (feed-checkin.ts pulses its
// topic chips the way renderTopicChips does the filter box's).
const loadingListeners = new Set<() => void>();
const notifyLoading = () => loadingListeners.forEach(fn => fn());

/** Whether a just-added topic's first post is still loading. */
export function isTopicLoading(topic: string): boolean {
  return introTopics.has(topic);
}

export function onTopicLoadingChange(fn: () => void): void {
  loadingListeners.add(fn);
}
let sweepTimer: ReturnType<typeof setInterval> | null = null;
const topicRows = new Set<HTMLElement>();

// ==================== Placed posts are tweets ====================
//
// Once placed, a post goes through the same pipeline as a tweet (content/
// index.ts processPost): it's evaluated, dimmed while pending, faded out and
// hidden, listed in the Filtered tab, restored when a phrase is removed or
// on Restore, and rechecked with the timeline — all by the tweet code, so
// it behaves exactly like one. The adapter is taught about injected posts:
// each is its own container (not the host tweet's cell, which hiding would
// take down), its content comes from the post (postContentFor), its action
// bar takes the Bounce trashcan after Open (where a tweet's goes after
// Share), and findPosts (content/index.ts) includes them via
// INJECTED_POST_SELECTOR.
export const INJECTED_POST_SELECTOR = `.${INJECTED_CLASS}[data-uri]`;
const placedPosts = new WeakMap<HTMLElement, BskyFeedPost>();
let processPost: ((post: HTMLElement) => void) | null = null;

export function isInjectedPost(el: Element): boolean {
  return el instanceof HTMLElement && placedPosts.has(el);
}

/** Where an injected post is from, or null for anything else (a tweet). */
export function injectedPostSource(el: Element): SeeMoreSource | null {
  return el instanceof HTMLElement ? placedPosts.get(el)?.source ?? null : null;
}

function teachAdapter(a: PlatformAdapter): void {
  const post = (el: HTMLElement) => placedPosts.get(el);
  const orig = {
    getPostContainer: a.getPostContainer.bind(a),
    getPostUrl: a.getPostUrl.bind(a),
    getPostContentKey: a.getPostContentKey.bind(a),
    isMainPost: a.isMainPost.bind(a),
    hidePost: a.hidePost.bind(a),
    getShareButton: a.getShareButton.bind(a),
    insertActionButton: a.insertActionButton.bind(a),
    extractPostContent: a.extractPostContent.bind(a),
    extractPostContentFromStore: a.extractPostContentFromStore.bind(a),
  };
  a.getPostContainer = el => (post(el) ? el : orig.getPostContainer(el));
  a.getPostUrl = el => post(el)?.url ?? orig.getPostUrl(el);
  a.getPostContentKey = el => post(el)?.url ?? orig.getPostContentKey(el);
  a.isMainPost = el => (post(el) ? false : orig.isMainPost(el));
  // Open stands in for Share: addWhyAnnoyingButton (content/ui.ts) adds the
  // trashcan only where there's one, and puts it right after.
  const openAction = (el: HTMLElement) => el.querySelector<HTMLElement>('.bsky-x-actions > .bsky-x-action-open');
  a.getShareButton = el => (post(el) ? openAction(el) : orig.getShareButton(el));
  // The tweet's filled trashcan; the bar centers it, so no wrapper.
  a.insertActionButton = (el, button) => {
    if (!post(el)) { orig.insertActionButton(el, button); return; }
    button.classList.add('ff-why-annoying-btn--x');
    openAction(el)?.after(button);
  };
  a.extractPostContent = el => { const p = post(el); return p ? postContentFor(p) : orig.extractPostContent(el); };
  a.extractPostContentFromStore = async el => { const p = post(el); return p ? postContentFor(p) : orig.extractPostContentFromStore(el); };
  // Hide just the post, the way the X adapter hides a tweet's cell (now if
  // it's on or below the screen; above it, marked for the scroll handler).
  // Never the threaded-reply walk: the post's siblings are its host tweet.
  a.hidePost = el => {
    if (!post(el)) { noteTweetHidden(orig.getPostContentKey(el)); orig.hidePost(el); return; }
    el.dataset.filteredByExtension = 'true';
    if (el.getBoundingClientRect().bottom > 0) el.style.display = 'none';
  };
}

export function initBlueskySeeMore(platformAdapter: PlatformAdapter, hooks: { processPost: (post: HTMLElement) => void }): void {
  if (platformAdapter.siteId !== 'twitter') return;
  adapter = platformAdapter;
  processPost = hooks.processPost;
  teachAdapter(adapter);
  gapRemaining = nextSlotGap();
  void getStorage([SEE_MORE_TOPICS_KEY, SEE_MORE_EVERY_KEY, SEE_MORE_SEEN_KEY, SEE_MORE_SOURCE_KEY, SEE_MORE_SHOW_NSFW_KEY, SEE_MORE_PACING_KEY]).then(d => {
    injectEvery = clampSeeMoreEvery(d[SEE_MORE_EVERY_KEY]);
    pacing = parsePacing(d[SEE_MORE_PACING_KEY]);
    gapRemaining = Math.min(gapRemaining, nextSlotGap());
    sourceSetting = clampSeeMoreSource(d[SEE_MORE_SOURCE_KEY]);
    showNsfw = d[SEE_MORE_SHOW_NSFW_KEY] === true;
    for (const uri of d[SEE_MORE_SEEN_KEY] ?? []) impressedUris.add(uri);
    setTopics(d[SEE_MORE_TOPICS_KEY] ?? []);
  });
  // Save pending impressions when the tab is hidden or closed, rather than
  // losing up to IMPRESSION_FLUSH_MS of them.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      void flushImpressions();
      flushPacing();
    } else {
      for (const t of topics) void refill(t); // searches skipped while hidden
    }
    restartDwellTiming();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    // Impressions from other tabs, so they skip what this one has shown too.
    if (changes[SEE_MORE_SEEN_KEY]) for (const uri of (changes[SEE_MORE_SEEN_KEY].newValue as string[] | undefined) ?? []) impressedUris.add(uri);
    if (changes[SEE_MORE_EVERY_KEY]) injectEvery = clampSeeMoreEvery(changes[SEE_MORE_EVERY_KEY].newValue);
    if (changes[SEE_MORE_SOURCE_KEY]) {
      sourceSetting = clampSeeMoreSource(changes[SEE_MORE_SOURCE_KEY].newValue);
      // Candidates belong to the old source mix; start
      // every topic over. Posts already placed in the timeline stay.
      returnedUris.clear();
      pools.clear();
      setTopics(topics);
      if (showNsfw) {
        // A Yes (or the toggle) with topics' NSFW posts held: in they go.
        askNsfwTopics.clear();
        for (const [t, posts] of heldNsfw) void introduceNsfw(t, posts);
        heldNsfw.clear();
      }
    }
    if (changes[SEE_MORE_SHOW_NSFW_KEY]) {
      showNsfw = changes[SEE_MORE_SHOW_NSFW_KEY].newValue === true;
      if (!showNsfw) {
        // Take down NSFW posts already placed in the timeline.
        releasePosts(post => post.nsfw);
      }
      // Pages fetched with the setting off dropped NSFW posts; start over so
      // turning it on can show them.
      returnedUris.clear();
      pools.clear();
      setTopics(topics);
    }
    if (changes[`descriptions_${adapter.siteId}`] || changes[filteringPausedKeyFor(adapter.siteId, currentPauseScope())]) {
      rescreenAfterFilterChange();
    }
    if (changes[SEE_MORE_TOPICS_KEY]) setTopics((changes[SEE_MORE_TOPICS_KEY].newValue as string[] | undefined) ?? []);
  });
}

function setTopics(next: string[]): void {
  topics = next.slice(0, MAX_SEE_MORE_TOPICS);
  // Added since the page loaded (here or in another tab): the user just
  // asked for more.
  if (knownTopics && topics.some(t => !knownTopics!.has(t))) boost = 1;
  knownTopics = new Set(topics);
  for (const t of Object.keys(pacing.topics)) if (!topics.includes(t)) delete pacing.topics[t];
  for (const t of [...pools.keys()]) if (!topics.includes(t)) pools.delete(t);
  for (const t of [...introTopics]) if (!topics.includes(t)) introTopics.delete(t);
  for (const t of [...introAnchors.keys()]) if (!topics.includes(t)) introAnchors.delete(t);
  for (const t of [...askNsfwTopics]) if (!topics.includes(t)) askNsfwTopics.delete(t);
  for (const t of [...heldNsfw.keys()]) if (!topics.includes(t)) heldNsfw.delete(t);
  releasePosts(post => !topics.includes(post.topic));
  for (const t of topics) if (!pools.has(t)) pools.set(t, { ready: [], unchecked: [], busy: false, checking: 0, noVerdicts: 0, retryAt: 0 });
  for (const t of topics) void refill(t);
  if (topics.length && !sweepTimer) sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS);
  if (!topics.length && sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
  topicRows.forEach(row => { if (row.isConnected) renderTopicChips(row); else topicRows.delete(row); });
  notifyLoading();
}

// ==================== Candidate pool ====================

// Posts already sent to the back of the queue once for want of a verdict.
const requeued = new WeakSet<BskyFeedPost>();

/** Screens one candidate and files it: ready if it shows, gone if a filter
 *  hides it, back of the queue (once) if there was no verdict. */
async function checkCandidate(topic: string, pool: TopicPool, post: BskyFeedPost): Promise<void> {
  pool.checking++;
  try {
    const verdict = await screen(post);
    if (pools.get(topic) !== pool) return;
    if (verdict === 'unknown') {
      if (!requeued.has(post)) { requeued.add(post); pool.unchecked.push(post); }
      if (++pool.noVerdicts >= HIDE_CHECK_CONCURRENCY) {
        pool.noVerdicts = 0;
        pool.retryAt = Date.now() + SCREEN_RETRY_MS;
        console.log(`[Bouncer] See more: ${HIDE_CHECK_CONCURRENCY} filter checks in a row got no verdict; pausing "${topic}" for ${SCREEN_RETRY_MS / 1000}s`);
      }
      return;
    }
    pool.noVerdicts = 0;
    if (verdict === 'show') {
      pool.ready.push(post);
      if (introTopics.has(topic)) endIntro(topic, introducePost(topic) ? null : 'no free gap in reach on screen');
      else scheduleFillNear();
    }
  } finally {
    pool.checking--;
    // A straggler finishing may be what the pool was waiting on.
    if (pools.get(topic) === pool && pool.ready.length < READY_TARGET) void refill(topic);
  }
}

async function refill(topic: string): Promise<void> {
  const pool = pools.get(topic);
  if (!pool || pool.busy || Date.now() < pool.retryAt) return;
  // Background tabs don't search: each open X tab pages every topic on its
  // own, and only the visible one is being read. They catch up when shown.
  // Nor do pages without the home timeline, where posts are never placed
  // (like the Android app's off-screen push-settings tab, which Gecko counts
  // as visible); placing posts on /home calls this again.
  if (document.hidden || !onHomeTimeline()) return;
  pool.busy = true;
  try {
    while (pools.get(topic) === pool && pool.ready.length < READY_TARGET) {
      if (!pool.unchecked.length) {
        if (Date.now() < pool.retryAt) break;
        // There's no cursor: every search returns the best posts on the topic
        // that aren't in here — seen, placed, or already returned.
        const seen = buildSeenFilter([...impressedUris, ...seenUris, ...returnedUris]);
        // Ask for as many posts as the pool is short of, so a topic where
        // few candidates pass costs one search rather than one per page.
        // A new topic waiting for its slide-in asks for one, so the first
        // post isn't held back while the backend looks for more.
        const want = introTopics.has(topic) ? 1 : Math.max(1, READY_TARGET - pool.ready.length);
        const now = Date.now();
        while (searchTimes.length && now - searchTimes[0] >= 60000) searchTimes.shift();
        if (searchTimes.length >= MAX_SEARCHES_PER_MINUTE) {
          console.warn(`[Bouncer] See more: ${MAX_SEARCHES_PER_MINUTE} searches in the last minute; pausing "${topic}"`);
          pool.retryAt = searchTimes[0] + 60000;
          break;
        }
        searchTimes.push(now);
        const res: (BskySearchResult & { error?: string }) | undefined = await chrome.runtime.sendMessage({ type: 'fetchBlueskyPosts', topic, sources: seeMoreSources(sourceSetting), seen, want });
        if (!res?.posts || res.error) { pool.retryAt = Date.now() + SEARCH_RETRY_MS; break; }
        for (const uri of res.returned) returnedUris.add(uri);
        if (res.exhausted) pool.retryAt = Date.now() + EXHAUSTED_RETRY_MS;
        if (!showNsfw && res.posts.some(p => p.nsfw) && askNsfwTopics.delete(topic)) {
          heldNsfw.set(topic, res.posts.filter(p => p.nsfw));
          if (!showNsfwPrompt(topic, () => heldNsfw.delete(topic))) heldNsfw.delete(topic);
        }
        pool.unchecked.push(...shuffled(res.posts.filter(p => allowed(p) && !alreadyShown(p))));
        continue;
      }
      // A new topic's first post goes in without waiting for its filter check:
      // placed, it's screened like a tweet anyway (dimmed while pending,
      // faded out if a filter matches), and the check is the slowest step
      // between the tap and the post. Only the instant structural phrases
      // ("no reposts", …) are checked first.
      if (introTopics.has(topic)) {
        const first = pool.unchecked.findIndex(p => !alreadyShown(p) && allowed(p));
        if (first >= 0) {
          const [post] = pool.unchecked.splice(first, 1);
          if (!await structurallyHidden(post) && pools.get(topic) === pool) {
            pool.ready.unshift(post);
            endIntro(topic, introducePost(topic) ? null : 'no free gap in reach on screen');
          }
          continue;
        }
      }
      // A few at a time, in parallel; each post joins the pool as soon as it
      // passes, so a new topic's first post isn't held up by slower checks.
      // Stragglers keep running after STRAGGLER_WAIT_MS (counted in
      // `checking`) and still join when they finish.
      if (pool.checking >= MAX_CHECKS_IN_FLIGHT) break;
      const batch = pool.unchecked.splice(0, HIDE_CHECK_CONCURRENCY).filter(p => !alreadyShown(p) && allowed(p));
      const checks = Promise.all(batch.map(post => checkCandidate(topic, pool, post)));
      await Promise.race([checks, new Promise(r => setTimeout(r, STRAGGLER_WAIT_MS))]);
      if (Date.now() < pool.retryAt) break;
    }
  } catch (err) {
    console.warn('[Bouncer] See more: refill failed for', topic, err);
  } finally {
    pool.busy = false;
    // Nothing found (no results, or the search failed): stop the pulse. Only
    // for the topic's current pool: a removed topic's search can still be
    // running when the user adds it back, and must not end the new intro.
    if (pools.get(topic) === pool && introTopics.has(topic) && !pool.ready.length) endIntro(topic, 'search found no posts');
  }
}

/** `failure` says why the new topic's first post wasn't slid in (null: it was). */
function endIntro(topic: string, failure: string | null): void {
  introTopics.delete(topic);
  introAnchors.delete(topic);
  if (failure) console.log(`[Bouncer] See more: didn't slide in a post for new topic "${topic}": ${failure}`);
  topicRows.forEach(row => { if (row.isConnected) renderTopicChips(row); });
  notifyLoading();
}

// Screens a candidate against the user's Filter Out phrases the way a real
// tweet is: structural phrases ("no reposts", "videos") here, as the content
// script does, and the rest (plus AI-content detection) through the same
// pipeline. Only a definite "show" verdict passes. A timeout, error, or
// "retry" (local model not downloaded yet) is 'unknown': the post's filters
// never ran, so it waits (SCREEN_RETRY_MS) rather than being shown.
/** Whether a structural phrase ("no reposts", "videos") hides the post:
 *  screen's instant, local part. */
async function structurallyHidden(post: BskyFeedPost): Promise<boolean> {
  if (await getFilteringPaused(adapter.siteId, currentPauseScope())) return false;
  return !!findStructuralMatch(await getDescriptions(`descriptions_${adapter.siteId}`), postContentFor(post));
}

async function screen(post: BskyFeedPost): Promise<'show' | 'hide' | 'unknown'> {
  const content = postContentFor(post);
  try {
    if (!await getFilteringPaused(adapter.siteId, currentPauseScope())) {
      if (findStructuralMatch(await getDescriptions(`descriptions_${adapter.siteId}`), content)) return 'hide';
    }
    const verdict: Promise<PipelineResponse | undefined> = chrome.runtime.sendMessage({
      type: 'evaluatePost',
      evaluationId: crypto.randomUUID(),
      post: formatPostForEvaluation(content),
      rawText: content.text,
      imageUrls: content.imageUrls,
      postUrl: post.url,
      siteId: 'twitter',
      pauseScope: currentPauseScope(),
      isReply: false,
    });
    // A torn-down message channel can leave sendMessage pending forever;
    // don't let that wedge the pool.
    const res = await Promise.race([verdict, new Promise<undefined>(r => setTimeout(r, FILTER_CHECK_TIMEOUT_MS))]);
    if (res && typeof res === 'object' && 'shouldHide' in res) return res.shouldHide ? 'hide' : 'show';
    console.log('[Bouncer] See more: no filter verdict for', post.uri, res ?? 'timeout');
    return 'unknown';
  } catch (err) {
    console.log('[Bouncer] See more: filter check failed for', post.uri, err);
    return 'unknown';
  }
}

/** A post as the tweet pipeline sees it, the counterpart of the X adapter's
 *  extractPostContent. Screening and the pipeline (once placed) both use
 *  this, so they produce the same evaluation text and images, and the
 *  pipeline's check of a placed post is a cache hit on its screening. Quoted
 *  text is folded in the way the X adapter does for quote tweets, and a
 *  reply's parent (shown above it) the same way. */
function postContentFor(post: BskyFeedPost): PostContent {
  const quote = post.quote && post.quote !== 'unavailable' ? post.quote : null;
  const quoted = quote?.text ? ` [Quoted: ${quote.text}]` : '';
  const parent = post.parent?.text ? ` [Replying to: ${post.parent.text}]` : '';
  const imageUrls = screeningImageUrls(post);
  return {
    text: post.text + quoted + parent,
    author: post.authorName,
    handle: `@${post.authorHandle}`,
    avatarUrl: post.avatarUrl,
    timeText: formatRelativeTime(post.createdAt) || null,
    textHtml: post.text ? renderText(post).innerHTML : '',
    quote: quote
      ? { textHtml: renderText({ text: quote.text, links: [] }).innerHTML, author: quote.authorName, handle: `@${quote.authorHandle}`, avatarUrl: quote.avatarUrl, timeText: formatRelativeTime(quote.createdAt) || null }
      : null,
    postUrl: post.url,
    imageUrls,
    displayImageUrls: post.images.length ? post.images.map(i => i.fullUrl) : undefined,
    hasMediaContainer: imageUrls.length > 0,
    // An injected post is never a repost (they come from search, not
    // someone's timeline); a video's poster stands in for it.
    isRepost: false,
    hasVideo: post.isVideo,
  };
}

// The images a post is screened with, like the X adapter's for a tweet: its
// photos or video poster and link-card thumbnail, then the quoted post's and
// (for a reply, whose parent is shown with it) the parent's. Feed-size
// thumbnails, at most MAX_SCREENING_IMAGES of them.
const MAX_SCREENING_IMAGES = 4;
function screeningImageUrls(post: BskyFeedPost): string[] {
  const media = (p: Pick<BskyFeedPost, 'images' | 'external'>) =>
    [...p.images.map(i => i.url), ...(p.external?.thumbUrl ? [p.external.thumbUrl] : [])];
  const quote = post.quote && post.quote !== 'unavailable' ? post.quote : null;
  const urls = [...media(post), ...(quote ? media(quote) : []), ...(post.parent ? media(post.parent) : [])];
  return [...new Set(urls)].slice(0, MAX_SCREENING_IMAGES);
}

// The user's Filter Out phrases (or pause) changed: start every topic over,
// so candidates are screened against the new phrases (and ones the old
// phrases hid can come back). Placed posts need nothing here: they're in the
// tweet pipeline (see "Placed posts are tweets" below), which rechecks,
// hides and restores them as it does tweets.
function rescreenAfterFilterChange(): void {
  returnedUris.clear();
  pools.clear();
  setTopics(topics);
}

/** A page of candidates in random order. Pages arrive best-first and every
 *  post on one has already passed the relevance check, so shuffling within
 *  a page keeps the overall order while two reloads don't serve exactly
 *  the same sequence. */
function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ==================== Impressions ====================

function observeImpression(root: HTMLElement, uri: string): void {
  if (impressedUris.has(uri) || typeof IntersectionObserver === 'undefined') return;
  impressionObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      const target = entry.target as HTMLElement;
      if (entry.isIntersecting) {
        if (!dwellTimers.has(target)) {
          dwellTimers.set(target, setTimeout(() => {
            dwellTimers.delete(target);
            stopObserving(target);
            // Removed mid-dwell (X recycled the cell): not a full second on screen.
            if (target.isConnected) {
              markImpressed(target.dataset.uri ?? '');
              markImpressed(target.dataset.parentUri ?? '');
            }
          }, IMPRESSION_DWELL_MS));
        }
      } else {
        clearTimeout(dwellTimers.get(target));
        dwellTimers.delete(target);
      }
    }
  }, { threshold: IMPRESSION_VISIBLE_RATIO });
  impressionObserver.observe(root);
  observedRoots.add(root);
}

function stopObserving(root: HTMLElement): void {
  impressionObserver?.unobserve(root);
  observedRoots.delete(root);
  clearTimeout(dwellTimers.get(root));
  dwellTimers.delete(root);
}

function markImpressed(uri: string): void {
  if (!uri || impressedUris.has(uri)) return;
  impressedUris.add(uri);
  pendingImpressions.add(uri);
  flushTimer ??= setTimeout(() => void flushImpressions(), IMPRESSION_FLUSH_MS);
}

// Batched, and merged with what's stored, so tabs don't overwrite each
// other's impressions.
async function flushImpressions(): Promise<void> {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
  if (!pendingImpressions.size) return;
  const added = [...pendingImpressions];
  pendingImpressions.clear();
  try {
    const stored = (await getStorage([SEE_MORE_SEEN_KEY]))[SEE_MORE_SEEN_KEY] ?? [];
    await setStorage({ [SEE_MORE_SEEN_KEY]: mergeSeenUris(stored, added) });
  } catch (err) {
    console.warn('[Bouncer] See more: saving seen posts failed:', err);
    for (const uri of added) pendingImpressions.add(uri);
  }
}

// Topics of the latest posts taken, oldest first (MAX_TOPIC_SHARE).
const recentTopics: string[] = [];

/** Whether one more post from `topic` would put it over MAX_TOPIC_SHARE of
 *  the recent window. */
function overShare(topic: string): boolean {
  const recent = [...recentTopics, topic].slice(-RECENT_TOPICS_WINDOW);
  return recent.filter(t => t === topic).length > MAX_TOPIC_SHARE * RECENT_TOPICS_WINDOW;
}

/** Whether `topic` has had less than MIN_TOPIC_SHARE of the recent window. */
function underShare(topic: string): boolean {
  return recentTopics.filter(t => t === topic).length < MIN_TOPIC_SHARE * RECENT_TOPICS_WINDOW;
}

/** The next post, from the topic that wins this round of Thompson sampling
 *  (rankTopics) among those with one ready, except that topics under their
 *  floor go first and a topic over its ceiling goes last (taken only when
 *  no other topic has a post). */
function takePost(): BskyFeedPost | null {
  const ranked = rankTopics(topics, pacing);
  const under = ranked.filter(underShare);
  const over = ranked.filter(t => !under.includes(t) && overShare(t));
  const order = [...under, ...ranked.filter(t => !under.includes(t) && !over.includes(t)), ...over];
  for (const topic of order) {
    const pool = pools.get(topic);
    if (!pool) continue;
    let post = pool.ready.shift();
    while (post && (alreadyShown(post) || !allowed(post))) post = pool.ready.shift();
    void refill(topic);
    if (!post) continue;
    for (const uri of shownUris(post)) seenUris.add(uri);
    recentTopics.push(topic);
    if (recentTopics.length > RECENT_TOPICS_WINDOW) recentTopics.shift();
    return post;
  }
  return null;
}

// ==================== Pacing ====================

/** Tweets to count before the next slot: at the ceiling while there are
 *  hidden tweets to make up for, else at the learned rate. */
function nextSlotGap(): number {
  if (hiddenCredits > 0) {
    hiddenCredits--;
    return nextGap(1 / injectEvery, injectEvery);
  }
  return nextGap(targetShare(meanOf(pacing.global), injectEvery, boost), injectEvery);
}

function noteTweetHidden(hostKey: string | null): void {
  if (!hostKey || !countedHostKeys.has(hostKey) || creditedHosts.has(hostKey)) return;
  creditedHosts.add(hostKey);
  hiddenCredits = Math.min(MAX_HIDDEN_CREDITS, hiddenCredits + 1);
}

/** Time `el` (a tweet, or an injected post) on screen, once: tweets set the
 *  user's normal pace, injected posts are judged against it. */
function observeDwell(el: HTMLElement): void {
  if (typeof IntersectionObserver === 'undefined') return;
  if (isInjectedPost(el) && (dwellJudged.has(el.dataset.uri ?? '') || clickJudged.has(el.dataset.uri ?? ''))) return;
  pacingObserver ??= new IntersectionObserver(entries => {
    const now = performance.now();
    for (const entry of entries) {
      const target = entry.target as HTMLElement;
      if (entry.isIntersecting) {
        if (!visibleSince.has(target)) visibleSince.set(target, { at: now, height: entry.boundingClientRect.height });
        continue;
      }
      const since = visibleSince.get(target);
      if (!since) continue;
      stopDwell(target);
      finishDwell(target, now - since.at, since.height);
    }
  });
  pacingObserver.observe(el);
  pacedEls.add(el);
}

function stopDwell(el: HTMLElement): void {
  pacingObserver?.unobserve(el);
  pacedEls.delete(el);
  visibleSince.delete(el);
}

/** The tab was hidden or shown: time spent hidden isn't dwell. Re-observing
 *  starts each element's timing over (the observer reports anything already
 *  on screen right away). */
function restartDwellTiming(): void {
  for (const el of pacedEls) {
    visibleSince.delete(el);
    pacingObserver?.unobserve(el);
    if (document.visibilityState === 'visible') pacingObserver?.observe(el);
  }
}

function finishDwell(el: HTMLElement, ms: number, height: number): void {
  if (ms > MAX_DWELL_MS || !height) return;
  const rate = dwellRate(ms, height, window.innerHeight);
  const post = placedPosts.get(el);
  if (!post) {
    tweetRates.push(rate);
    if (tweetRates.length > MAX_TWEET_SAMPLES) tweetRates.shift();
    return;
  }
  // Too few tweets yet to know the user's pace; it isn't judged.
  if (tweetRates.length < MIN_TWEET_SAMPLES || dwellJudged.has(post.uri) || clickJudged.has(post.uri)) return;
  dwellJudged.add(post.uri);
  judge(post.topic, engagementFromDwell(rate, median(tweetRates)), `${Math.round(ms)} ms on screen`);
}

function judge(topic: string, engagement: number, why: string): void {
  if (!topics.includes(topic)) return;
  pacing = recordOutcome(pacing, topic, engagement);
  const share = targetShare(meanOf(pacing.global), injectEvery, boost);
  console.log(`[Bouncer] See more: "${topic}" post engagement ${engagement.toFixed(2)} (${why}); topic ${meanOf(pacing.topics[topic]).toFixed(2)}, timeline now ~1 in ${(1 / share).toFixed(1)}`);
  pacingSaveTimer ??= setTimeout(flushPacing, PACING_SAVE_MS);
}

function flushPacing(): void {
  if (pacingSaveTimer) clearTimeout(pacingSaveTimer);
  pacingSaveTimer = null;
  void setStorage({ [SEE_MORE_PACING_KEY]: pacing }).catch(err => console.warn('[Bouncer] See more: saving pacing failed:', err));
}

/** Whether a post below `cell` would share the screen with another
 *  injected post (MIN_POST_SPACING). */
function nearAnotherPost(cell: HTMLElement): boolean {
  const top = cell.getBoundingClientRect().bottom;
  const minGap = window.innerHeight * MIN_POST_SPACING;
  for (const other of document.querySelectorAll<HTMLElement>(`.${INJECTED_CLASS}`)) {
    if (other.parentElement === cell) continue;
    const r = other.getBoundingClientRect();
    if (!r.height) continue; // hidden
    const gap = r.top >= top ? r.top - top : top - r.bottom;
    if (gap < minGap) return true;
  }
  return false;
}

// ==================== Placement ====================

function onHomeTimeline(): boolean {
  return location.pathname === '/home';
}

/** Called for every tweet the post observer processes (including recycled ones). */
export function noteTimelinePost(article: HTMLElement): void {
  // Tweets are counted even with no topics yet, so the slots are already in
  // place when the first topic's posts arrive.
  if (!adapter || !onHomeTimeline()) return;
  const cell = adapter.getPostContainer(article);
  if (cell === article) return;
  const hostKey = adapter.getPostContentKey(article);
  if (!hostKey) return;

  cell.querySelectorAll<HTMLElement>(`:scope > .${INJECTED_CLASS}`).forEach(e => {
    if (e.dataset.hostKey !== hostKey) e.remove();
  });
  restoreCardPosts(cell, hostKey);
  let assigned = cardPosts.has(hostKey);
  for (const slot of ['above', 'below'] as const) {
    const post = postBySlot.get(slotKey(hostKey, slot));
    if (!post) continue;
    assigned = true;
    if (!injectedIn(cell, slot)) placePost(cell, renderPost(post, hostKey, slot), slot);
  }
  if (assigned) return;
  if (dueHosts.has(hostKey)) { watchDue(cell); return; }

  if (!countedHostKeys.has(hostKey)) {
    countedHostKeys.add(hostKey);
    gapRemaining--;
    boost = decayBoost(boost);
    observeDwell(article);
  }
  if (gapRemaining > 0) return;
  // Don't wedge a foreign post between a tweet and its reply.
  if (adapter.threadContinuesBelow?.(cell)) return;
  if (cell.dataset.filteredByExtension) return;

  gapRemaining = nextSlotGap();
  noteSlot(`due (next in ${gapRemaining + 1} tweets)`);
  dueHosts.add(hostKey);
  watchDue(cell);
}

function watchDue(cell: HTMLElement): void {
  if (typeof IntersectionObserver === 'undefined') return;
  fillObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      const target = entry.target as HTMLElement;
      if (entry.isIntersecting) nearCells.add(target);
      else nearCells.delete(target);
    }
    scheduleFillNear();
  }, { rootMargin: FILL_AHEAD_MARGIN });
  fillObserver.observe(cell);
  watchedCells.add(cell);
}

function unwatch(cell: HTMLElement): void {
  fillObserver?.unobserve(cell);
  watchedCells.delete(cell);
  nearCells.delete(cell);
}

/** Fill the due slots within FILL_AHEAD_MARGIN, top to bottom, from the
 *  topic rotation. A slot whose spot is already on screen (no post was
 *  ready in time) passes to the next tweet, so no post pops in where the
 *  user is looking and the slot isn't lost. Runs when a due tweet comes
 *  near and whenever a post becomes ready. */
// What became of each due slot in this page load, for tuning the pacing
// (logged with a running tally).
const slotOutcomes: Record<string, number> = {};
function noteSlot(outcome: string): void {
  slotOutcomes[outcome] = (slotOutcomes[outcome] ?? 0) + 1;
  console.log(`[Bouncer] See more slot: ${outcome}`, JSON.stringify(slotOutcomes));
}

function fillNear(): void {
  if (!adapter || !onHomeTimeline()) return;
  const cells = [...nearCells].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  for (const cell of cells) {
    const article = cell.isConnected ? cell.querySelector<HTMLElement>(adapter.selectors.post) : null;
    const hostKey = article ? adapter.getPostContentKey(article) : null;
    // Recycled for another tweet, or already filled.
    if (!hostKey || !dueHosts.has(hostKey) || postBySlot.has(slotKey(hostKey, 'below'))) { unwatch(cell); continue; }
    if (cell.dataset.filteredByExtension || adapter.threadContinuesBelow?.(cell)) {
      // Hidden by a filter, or its reply has rendered below it since it was
      // made due: the next tweet takes the slot.
      noteSlot(cell.dataset.filteredByExtension ? 'passed: tweet filtered' : 'passed: thread continues');
      dueHosts.delete(hostKey);
      unwatch(cell);
      gapRemaining = 0;
      continue;
    }
    if (cell.getBoundingClientRect().bottom <= window.innerHeight) {
      noteSlot('passed: already on screen');
      dueHosts.delete(hostKey);
      unwatch(cell);
      gapRemaining = 0;
      continue;
    }
    if (nearAnotherPost(cell)) {
      // Two on one screen reads as heavy: the next tweet takes the slot.
      noteSlot('passed: too close to another post');
      dueHosts.delete(hostKey);
      unwatch(cell);
      gapRemaining = 0;
      continue;
    }
    const post = takePost();
    if (!post) { noteSlot('waiting: no post ready'); return; }
    noteSlot('filled');
    dueHosts.delete(hostKey);
    unwatch(cell);
    postBySlot.set(slotKey(hostKey, 'below'), post);
    placePost(cell, renderPost(post, hostKey, 'below'), 'below');
  }
}

let fillScheduled = false;
function scheduleFillNear(): void {
  if (fillScheduled) return;
  fillScheduled = true;
  setTimeout(() => { fillScheduled = false; fillNear(); }, 0);
}

/** Take down placed posts matching `drop` (a removed topic, NSFW turned
 *  off). Their below-tweet slots become due again, to be refilled. */
function releasePosts(drop: (post: BskyFeedPost) => boolean): void {
  for (const [key, post] of postBySlot) {
    if (!drop(post)) continue;
    postBySlot.delete(key);
    if (key.startsWith('below:')) dueHosts.add(key.slice('below:'.length));
  }
  for (const [hostKey, posts] of cardPosts) {
    const kept = posts.filter(p => !drop(p.post));
    if (kept.length) cardPosts.set(hostKey, kept);
    else cardPosts.delete(hostKey);
  }
  document.querySelectorAll<HTMLElement>(`.${INJECTED_CLASS}`).forEach(el => {
    if (el.dataset[CARD_POST_ATTR]) {
      if (!cardPosts.get(el.dataset.hostKey ?? '')?.some(p => p.post.uri === el.dataset.uri)) el.remove();
      return;
    }
    const slot: Slot = el.dataset.slot === 'above' ? 'above' : 'below';
    if (postBySlot.has(slotKey(el.dataset.hostKey ?? '', slot))) return;
    const cell = el.parentElement;
    el.remove();
    if (cell && slot === 'below') watchDue(cell);
  });
}

function injectedIn(cell: Element, slot: Slot): boolean {
  return !!cell.querySelector(`:scope > .${INJECTED_CLASS}[data-slot="${slot}"]:not([data-card-post])`);
}

/** Puts a remounted cell's card posts back, newest first, right after its
 *  check-in card (or, before the card is back, ahead of the slot's own post;
 *  feed-checkin's attachCard then puts the card in front of them). */
function restoreCardPosts(cell: HTMLElement, hostKey: string): void {
  const posts = cardPosts.get(hostKey);
  if (!posts?.length || cell.querySelector(`:scope > [data-card-post]`)) return;
  const roots = posts.map(({ post, tap }) => {
    const root = renderPost(post, hostKey, 'below');
    root.dataset[CARD_POST_ATTR] = String(tap);
    return root;
  });
  const card = cell.querySelector<HTMLElement>(':scope > .bouncer-checkin');
  const before = cell.querySelector(`:scope > .${INJECTED_CLASS}[data-slot="below"]`);
  if (card) card.after(...roots);
  else if (before) before.before(...roots);
  else cell.append(...roots);
  roots.forEach(root => processPost?.(root));
}

function placePost(cell: Element, root: HTMLElement, slot: Slot): void {
  if (slot === 'above') cell.prepend(root);
  else cell.appendChild(root);
  processPost?.(root);
}

// Where a newly added topic's first post goes: the topmost gap between tweets
// (under a tweet, or above one) that is on screen with room left below it.
// When there's none — a tall post introduced moments earlier can fill the
// screen — the nearest gap further down is used and the page scrolls so the
// new post lands mid-screen.
const INTRO_MIN_Y_PX = 80;           // below X's sticky header
const INTRO_MIN_ROOM_PX = 240;       // visible space wanted below the gap
const INTRO_MAX_SCROLL_RATIO = 1.5;  // farthest fallback gap, in viewports
const INTRO_ANIMATION_MS = 450;

// `after`: the card to insert the post right after, instead of the slot.
interface IntroSlot { cell: HTMLElement; hostKey: string; slot: Slot; y: number; after?: HTMLElement; tap?: number }

/** Free gaps between timeline tweets, top to bottom: above and below each
 *  tweet, where it doesn't have a See more post yet. */
function introSlots(): IntroSlot[] {
  // Never wedge a foreign post between a tweet and its reply.
  const joinedBelow = (cell: Element | null) => !!cell && !!adapter.threadContinuesBelow?.(cell);
  const slots: IntroSlot[] = [];
  for (const article of document.querySelectorAll<HTMLElement>(adapter.selectors.post)) {
    const cell = adapter.getPostContainer(article);
    if (cell === article || cell.dataset.filteredByExtension) continue;
    const hostKey = adapter.getPostContentKey(article);
    if (!hostKey) continue;
    const free = (slot: Slot) => !postBySlot.has(slotKey(hostKey, slot)) && !injectedIn(cell, slot);
    const rect = cell.getBoundingClientRect();
    if (free('above') && !joinedBelow(cell.previousElementSibling)) slots.push({ cell, hostKey, slot: 'above', y: rect.top });
    if (free('below') && !joinedBelow(cell)) slots.push({ cell, hostKey, slot: 'below', y: rect.bottom });
  }
  return slots;
}

/** Right after the card the topic was added from (see addTopic): its
 *  first post is inserted there, above whatever is already below the card.
 *  Nothing else is checked. Null once X has recycled the card's cell. */
function anchoredSlot(topic: string): IntroSlot | null {
  const anchor = introAnchors.get(topic);
  if (!anchor) return null;
  const { card, tap } = anchor;
  const cell = card.isConnected ? card.parentElement : null;
  const hostKey = card.dataset.hostKey;
  if (!cell || !hostKey) {
    console.log(`[Bouncer] See more: the card "${topic}" was added from is gone (cell recycled); placing its first post in a free gap`);
    return null;
  }
  const slot: Slot = card.dataset.slot === 'above' ? 'above' : 'below';
  return { cell, hostKey, slot, y: card.getBoundingClientRect().bottom, after: card, tap };
}

/** Put `topic`'s first ready post in view right away, with a slide-in:
 *  directly below the element it was added from, if any, else in a gap
 *  between tweets. Returns false when there's no gap within reach (not on the
 *  home timeline, say); the post then stays in the pool for the normal
 *  rotation. */
function introducePost(topic: string): boolean {
  if (!adapter || !onHomeTimeline()) return false;
  const pool = pools.get(topic);
  if (!pool) return false;
  const slots = introSlots().filter(s => s.y >= INTRO_MIN_Y_PX);
  const maxY = window.innerHeight - INTRO_MIN_ROOM_PX;
  const slot = anchoredSlot(topic)
    ?? slots.find(s => s.y <= maxY)
    ?? slots.find(s => s.y <= window.innerHeight * INTRO_MAX_SCROLL_RATIO);
  if (!slot) return false;

  let post = pool.ready.shift();
  while (post && (alreadyShown(post) || !allowed(post))) post = pool.ready.shift();
  void refill(topic);
  if (!post) return false;
  for (const uri of shownUris(post)) seenUris.add(uri);
  const root = renderPost(post, slot.hostKey, slot.slot);
  if (slot.after) {
    // Inserted right after the card, above everything already below it;
    // nothing is moved or replaced. No scroll: the user just tapped there.
    console.log(`[Bouncer] See more: "${topic}"'s first post goes in right below the card`);
    const tap = slot.tap ?? ++taps;
    root.dataset[CARD_POST_ATTR] = String(tap);
    const list = [...(cardPosts.get(slot.hostKey) ?? []), { post, tap }].sort((a, b) => b.tap - a.tap);
    cardPosts.set(slot.hostKey, list);
    // After the card and any later taps' posts, so above every earlier one.
    let at: Element = slot.after;
    while (at.nextElementSibling instanceof HTMLElement && Number(at.nextElementSibling.dataset[CARD_POST_ATTR]) > tap) {
      at = at.nextElementSibling;
    }
    at.after(root);
    processPost?.(root);
  } else {
    postBySlot.set(slotKey(slot.hostKey, slot.slot), post);
    if (slot.slot === 'below' && dueHosts.delete(slot.hostKey)) unwatch(slot.cell);
    placePost(slot.cell, root, slot.slot);
  }
  slideIn(root);
  if (!slot.after && slot.y > maxY) {
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollBy({ top: slot.y - window.innerHeight / 2, behavior: reduceMotion ? 'auto' : 'smooth' });
  }
  return true;
}

/** Open a gap next to the host tweet and slide the post into it. */
export function slideIn(root: HTMLElement): void {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const style = getComputedStyle(root);
  const full = { height: `${root.offsetHeight}px`, paddingTop: style.paddingTop, paddingBottom: style.paddingBottom };
  const easing = 'cubic-bezier(0.2, 0, 0, 1)';
  root.style.overflow = 'hidden';
  root.style.boxSizing = 'border-box';
  const grow = root.animate(
    [{ height: '0px', paddingTop: '0px', paddingBottom: '0px' }, full],
    { duration: INTRO_ANIMATION_MS, easing },
  );
  root.animate(
    [{ transform: 'translateX(-24px)', opacity: 0 }, { transform: 'translateX(0)', opacity: 1 }],
    { duration: INTRO_ANIMATION_MS, delay: INTRO_ANIMATION_MS / 3, easing, fill: 'backwards' },
  );
  root.animate(
    [{ backgroundColor: 'rgba(29, 155, 240, 0.12)' }, { backgroundColor: 'rgba(29, 155, 240, 0)' }],
    { duration: 1600, delay: INTRO_ANIMATION_MS, easing: 'ease-out' },
  );
  const done = () => { root.style.overflow = ''; root.style.boxSizing = ''; };
  grow.finished.then(done, done);
}

// X recycles cells and Bouncer hides filtered ones; drop injected posts whose
// host no longer matches, and give a hidden host's post to a later tweet.
function sweep(): void {
  for (const root of observedRoots) if (!root.isConnected) stopObserving(root);
  for (const el of pacedEls) if (!el.isConnected) stopDwell(el);
  for (const cell of watchedCells) if (!cell.isConnected) unwatch(cell);
  for (const video of players.keys()) if (!video.isConnected) stopVideo(video);
  document.querySelectorAll<HTMLElement>(`.${INJECTED_CLASS}`).forEach(el => {
    const cell = el.parentElement;
    const article = cell?.querySelector<HTMLElement>(adapter.selectors.post);
    const hostKey = el.dataset.hostKey ?? '';
    if (!cell || !article || adapter.getPostContentKey(article) !== hostKey) {
      el.remove();
      return;
    }
    if (cell.dataset.filteredByExtension && el.dataset[CARD_POST_ATTR]) {
      // Their card moves on to the next tweet (feed-checkin keepCardVisible); they don't.
      cardPosts.delete(hostKey);
      el.remove();
      return;
    }
    if (cell.dataset.filteredByExtension) {
      const key = slotKey(hostKey, el.dataset.slot === 'above' ? 'above' : 'below');
      const post = postBySlot.get(key);
      postBySlot.delete(key);
      el.remove();
      if (post) {
        for (const uri of shownUris(post)) seenUris.delete(uri);
        pools.get(post.topic)?.ready.unshift(post);
        gapRemaining = 0;
      }
    }
  });
}

// ==================== Rendering ====================

const SVG_NS = 'http://www.w3.org/2000/svg';
const BLUESKY_LOGO_PATH = 'm135.72 44.03c66.496 49.921 138.02 151.14 164.28 205.46 26.262-54.316 97.782-155.54 164.28-205.46 47.98-36.021 125.72-63.892 125.72 24.795 0 17.712-10.155 148.79-16.111 170.07-20.703 73.984-96.144 92.854-163.25 81.433 117.3 19.964 147.14 86.092 82.697 152.22-122.39 125.59-175.91-31.511-189.63-71.766-2.514-7.3797-3.6904-10.832-3.7077-7.8964-0.0174-2.9357-1.1937 0.51669-3.7077 7.8964-13.714 40.255-67.233 197.36-189.63 71.766-64.444-66.128-34.605-132.26 82.697-152.22-67.108 11.421-142.55-7.4491-163.25-81.433-5.9562-21.282-16.111-152.36-16.111-170.07 0-88.687 77.742-60.816 125.72-24.795z';
// X's own action icons (filled glyphs, copied from x.com), so the actions
// row matches the real tweets around it. X has no "open" action; that one
// stays a stroked outline icon.
const ICONS = {
  reply: 'M1.751 10c0-4.42 3.584-8 8.005-8h4.366c4.49 0 8.129 3.64 8.129 8.13 0 2.96-1.607 5.68-4.196 7.11l-8.054 4.46v-3.69h-.067c-4.49.1-8.183-3.51-8.183-8.01zm8.005-6c-3.317 0-6.005 2.69-6.005 6 0 3.37 2.77 6.08 6.138 6.01l.351-.01h1.761v2.3l5.087-2.81c1.951-1.08 3.163-3.13 3.163-5.36 0-3.39-2.744-6.13-6.129-6.13H9.756z',
  repost: 'M4.5 3.88l4.432 4.14-1.364 1.46L5.5 7.55V16c0 1.1.896 2 2 2H13v2H7.5c-2.209 0-4-1.79-4-4V7.55L1.432 9.48.068 8.02 4.5 3.88zM16.5 6H11V4h5.5c2.209 0 4 1.79 4 4v8.45l2.068-1.93 1.364 1.46-4.432 4.14-4.432-4.14 1.364-1.46 2.068 1.93V8c0-1.1-.896-2-2-2z',
  like: 'M16.697 5.5c-1.222-.06-2.679.51-3.89 2.16l-.805 1.09-.806-1.09C9.984 6.01 8.526 5.44 7.304 5.5c-1.243.07-2.349.78-2.91 1.91-.552 1.12-.633 2.78.479 4.82 1.074 1.97 3.257 4.27 7.129 6.61 3.87-2.34 6.052-4.64 7.126-6.61 1.111-2.04 1.03-3.7.477-4.82-.561-1.13-1.666-1.84-2.908-1.91zm4.187 7.69c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z',
  open: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14L21 3',
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Open an x.com URL inside X's own app, the way X's links do: same tab, no
 *  reload, Back returns to the timeline. X's router follows history
 *  popstate. If X hasn't rendered the new page shortly after (the injected
 *  card is still on screen, and no dialog opened for routes X shows as a
 *  modal over the timeline, like /photo/N), that's logged and the page
 *  loads it in full. */
function openInX(url: string, from: HTMLElement, opensModal = false): void {
  const target = new URL(url);
  history.pushState(null, '', target.pathname + target.search);
  window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
  setTimeout(() => {
    const modalOpen = opensModal && document.querySelector('[aria-modal="true"]');
    if (from.isConnected && !modalOpen && location.pathname === target.pathname) {
      console.warn('[Bouncer] See more: X did not route to', target.pathname, '- loading it in full');
      location.assign(target.href);
    }
  }, 1500);
}

/** Make an X post's x.com links open inside X (openInX) on a plain click;
 *  modified clicks (new tab, etc.) keep the browser's behavior. */
function routeLinksInX(root: HTMLElement): void {
  root.querySelectorAll<HTMLAnchorElement>('a[href^="https://x.com/"]').forEach(a => {
    a.removeAttribute('target');
    a.addEventListener('click', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      openInX(a.href, root);
    });
  });
}

function link(className: string, href: string, text?: string): HTMLAnchorElement {
  const a = el('a', className, text);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

function strokeIcon(d: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.75');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

// The X logo, for posts drawn from X (the backend's xstream).
const X_LOGO_PATH = 'M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z';

function xLogo(className: string): SVGSVGElement {
  return filledIcon(X_LOGO_PATH, className);
}

function filledIcon(d: string, className = ''): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  if (className) svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', 'currentColor');
  svg.appendChild(path);
  return svg;
}

/** The logo of the network a post is from. */
function sourceLogo(source: SeeMoreSource, className: string): SVGSVGElement {
  return source === 'x' ? xLogo(className) : blueskyLogo(className);
}

function blueskyLogo(className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 600 530');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', BLUESKY_LOGO_PATH);
  path.setAttribute('fill', 'currentColor');
  svg.appendChild(path);
  return svg;
}

function renderText(post: Pick<BskyFeedPost, 'text' | 'links'>): HTMLElement {
  const body = el('div', 'bsky-x-text');
  let pos = 0;
  for (const l of post.links) {
    if (l.start > pos) body.append(post.text.slice(pos, l.start));
    body.appendChild(link('bsky-x-link', l.href, post.text.slice(l.start, l.end)));
    pos = l.end;
  }
  if (pos < post.text.length) body.append(post.text.slice(pos));
  return body;
}

// X's fold for a long post: the timeline shows about a tweet's worth of
// text, and "Show more" unfolds the rest in place. Cut at the last space
// before FOLD_CHARS, keeping only the links wholly before the cut.
const FOLD_CHARS = 280;
function renderFoldableText(post: BskyFeedPost): HTMLElement[] {
  const full = renderText(post);
  if (post.text.length <= FOLD_CHARS) return [full];
  const space = post.text.lastIndexOf(' ', FOLD_CHARS);
  const cut = space > FOLD_CHARS / 2 ? space : FOLD_CHARS;
  const folded = renderText({ text: `${post.text.slice(0, cut).trimEnd()}…`, links: post.links.filter(l => l.end <= cut) });
  // Not in the card when renderPost routes its x.com links, so done here.
  if (post.source === 'x') routeLinksInX(full);
  const button = el('button', 'bsky-x-show-more', 'Show more');
  button.type = 'button';
  button.addEventListener('click', e => {
    e.preventDefault();
    e.stopPropagation();
    folded.replaceWith(full);
    button.remove();
  });
  return [folded, button];
}

// ==================== Media in the apps ====================

// In the apps, x.com's CSP applies to this script's <img> and <video> loads,
// and Bluesky's media hosts aren't on x.com's img-src list. The iOS app runs
// it in a WebKit content world, the Android app in x.com's page world. So
// the app fetches that media itself and it shows from a blob: URL, which
// img-src allows: iOS natively (feedfilterRemoteMedia, base64 reply),
// Android from its bridge extension's background (__ff_fetchRemoteMedia,
// web_ext_gecko/bridge_page.js). Chrome exempts a content script's <img>s
// from the page's CSP, so it doesn't need this.
// A handler the app registered with a reply: postMessage resolves to it.
interface NativeReplyHandler { postMessage(message: unknown): Promise<unknown> }
const nativeHandler = (name: string): NativeReplyHandler | undefined =>
  typeof webkit === 'undefined' ? undefined : webkit.messageHandlers?.[name] as unknown as NativeReplyHandler | undefined;
const NATIVE_MEDIA_HOSTS = new Set(['cdn.bsky.app', 'video.bsky.app']);
const canFetchNatively = () => !!window.__ff_fetchRemoteMedia || !!nativeHandler('feedfilterRemoteMedia');
const needsNativeFetch = (url: string) =>
  canFetchNatively() && NATIVE_MEDIA_HOSTS.has(new URL(url).hostname);

async function fetchNatively(url: string): Promise<Blob> {
  if (window.__ff_fetchRemoteMedia) {
    const reply = await window.__ff_fetchRemoteMedia(url);
    return new Blob([reply.buffer], { type: reply.type });
  }
  const reply = await nativeHandler('feedfilterRemoteMedia')!.postMessage(url) as { type: string; data: string };
  const bytes = Uint8Array.from(atob(reply.data), c => c.charCodeAt(0));
  return new Blob([bytes], { type: reply.type });
}

// Blob URLs by media URL: an avatar shows up again and again, and the
// lightbox reuses a post's images. The oldest are revoked past the cap; an
// image already showing one keeps its picture.
const MAX_BLOB_URLS = 60;
const blobUrls = new Map<string, Promise<string>>();

function blobUrlFor(url: string): Promise<string> {
  let blobUrl = blobUrls.get(url);
  if (blobUrl) {
    blobUrls.delete(url); // most recently used goes last
  } else {
    blobUrl = fetchNatively(url).then(blob => URL.createObjectURL(blob));
    blobUrl.catch(() => blobUrls.delete(url));
    if (blobUrls.size >= MAX_BLOB_URLS) {
      const [oldest, evicted] = blobUrls.entries().next().value!;
      blobUrls.delete(oldest);
      void evicted.then(u => URL.revokeObjectURL(u), () => {});
    }
  }
  blobUrls.set(url, blobUrl);
  return blobUrl;
}

/** Sets an image's src, via the app when x.com's CSP would block it.
 *  A failed native fetch is reported as the image's error event. */
function setImageSrc(image: HTMLImageElement, url: string): void {
  if (!needsNativeFetch(url)) { image.src = url; return; }
  blobUrlFor(url).then(
    blobUrl => { image.src = blobUrl; },
    err => {
      console.warn('[Bouncer] See more: native image fetch failed:', url, err);
      image.dispatchEvent(new Event('error'));
    },
  );
}

// A load can fail transiently (network blip, a request Chrome cancels while
// X loads its own media, a momentary CDN error), so retry once with a
// cache-busting query before giving up. Until the image loads it carries
// IMG_PENDING_CLASS, which keeps it invisible (no broken-image icon during
// the retry wait) and lets its container show a skeleton instead.
const IMAGE_RETRY_DELAY_MS = 1500;
const IMG_PENDING_CLASS = 'bsky-x-img-pending';

function loadWithRetry(image: HTMLImageElement, url: string, onGiveUp: () => void): void {
  let retried = false;
  image.classList.add(IMG_PENDING_CLASS);
  image.addEventListener('load', () => image.classList.remove(IMG_PENDING_CLASS));
  image.addEventListener('error', () => {
    if (!retried) {
      retried = true;
      setTimeout(() => setImageSrc(image, `${url}${url.includes('?') ? '&' : '?'}retry=1`), IMAGE_RETRY_DELAY_MS);
      return;
    }
    console.warn('[Bouncer] See more: image failed to load after a retry:', url);
    onGiveUp();
  });
  setImageSrc(image, url);
}

// ==================== Inline video ====================

// Videos play in place, the way a tweet's do: muted autoplay once half on
// screen, paused when scrolled away, native controls for sound, seeking and
// fullscreen; a GIF loops silently without them. X videos are MP4s (from
// video.twimg.com, which x.com's media-src allows) and play directly.
// Bluesky serves HLS with MPEG-TS segments, which only Safari (and the iOS
// app's WebKit) plays natively, so hls.js transmuxes into Media Source
// elsewhere. It's ~370 KB, so it's imported on the first video rather
// than bundled into content.js. Its blob: source is allowed by x.com's
// media-src; its fetches are the content script's, not the page's (in the
// Android app, which runs in the page world, BridgeLoader's). A video
// that can't play falls back to the poster, which opens the post.
// The apps can't import from an extension URL. They run hls.js's script
// build instead, which defines a global Hls: the Android app injects it on
// x.com, and the iOS app runs it in this content world when asked
// (feedfilterLoadScript).
const HLS_MODULE_PATH = 'dist/hls.light.min.mjs';
const VIDEO_AUTOPLAY_RATIO = 0.5;
// Start fetching the playlist a screen before the video scrolls in.
const VIDEO_PRELOAD_MARGIN = '100% 0px';

let hlsModule: Promise<typeof Hls | null> | null = null;
function loadHls(): Promise<typeof Hls | null> {
  hlsModule ??= (async () => {
    try {
      const global = globalThis as { Hls?: typeof Hls };
      const loadScript = nativeHandler('feedfilterLoadScript');
      if (!global.Hls && loadScript) await loadScript.postMessage('hls');
      const HlsCtor = global.Hls
        ?? (await import(chrome.runtime.getURL(HLS_MODULE_PATH)) as { default: typeof Hls }).default;
      return HlsCtor.isSupported() ? HlsCtor : null;
    } catch (err) {
      console.warn('[Bouncer] See more: hls.js unavailable, trying native HLS:', err);
      return null;
    }
  })();
  return hlsModule;
}

interface Player {
  url: string;
  onFail: () => void;
  hls: Hls | null;
  /** Settles once the source is attached and ready for play(). */
  ready: Promise<void> | null;
  /** At least half on screen (VIDEO_AUTOPLAY_RATIO). */
  visible: boolean;
  /** Paused by the user (not by scrolling away): don't autoplay it again. */
  userPaused: boolean;
  /** A pause() of ours is in flight, so its event isn't the user's. */
  autoPausing: boolean;
}
const players = new Map<HTMLVideoElement, Player>();
let preloadObserver: IntersectionObserver | null = null;
let autoplayObserver: IntersectionObserver | null = null;
const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

const isHls = (url: string) => new URL(url).pathname.endsWith('.m3u8');

const newLoaderStats = (): LoaderStats => ({
  aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0,
  loading: { start: 0, first: 0, end: 0 },
  parsing: { start: 0, end: 0 },
  buffering: { start: 0, first: 0, end: 0 },
});

/** hls.js loader for the Android app: there x.com's CSP blocks the page
 *  world's fetches from video.bsky.app, so the playlist and segments come
 *  through the bridge extension (__ff_fetchRemoteMedia), like the images. */
class BridgeLoader implements Loader<LoaderContext> {
  context: LoaderContext | null = null;
  stats = newLoaderStats();
  private callbacks: LoaderCallbacks<LoaderContext> | null = null;
  private loadId = 0;

  load(context: LoaderContext, _config: unknown, callbacks: LoaderCallbacks<LoaderContext>): void {
    const id = ++this.loadId;
    const stats = this.stats = newLoaderStats();
    this.context = context;
    this.callbacks = callbacks;
    stats.loading.start = performance.now();
    window.__ff_fetchRemoteMedia!(context.url).then(({ buffer }) => {
      if (id !== this.loadId) return;
      this.callbacks = null;
      // rangeEnd is exclusive, as in hls.js's own loaders.
      const data = context.rangeStart || context.rangeEnd
        ? buffer.slice(context.rangeStart ?? 0, context.rangeEnd || undefined)
        : buffer;
      stats.loading.first = stats.loading.end = performance.now();
      stats.loaded = stats.total = data.byteLength;
      stats.chunkCount = 1;
      callbacks.onSuccess({
        url: context.url,
        data: context.responseType === 'arraybuffer' ? data : new TextDecoder().decode(data),
        code: 200,
      }, stats, context, null);
    }, err => {
      if (id !== this.loadId) return;
      this.callbacks = null;
      callbacks.onError({ code: 0, text: String(err) }, context, null, stats);
    });
  }

  abort(): void {
    this.loadId++;
    const callbacks = this.callbacks;
    this.callbacks = null;
    if (!callbacks || !this.context) return;
    this.stats.aborted = true;
    callbacks.onAbort?.(this.stats, this.context, null);
  }

  destroy(): void {
    this.loadId++;
    this.callbacks = null;
    this.context = null;
  }
}


function attachVideo(video: HTMLVideoElement, player: Player): Promise<void> {
  player.ready ??= (async () => {
    if (!isHls(player.url)) {
      video.src = player.url;
      return;
    }
    const HlsCtor = await loadHls();
    if (!players.has(video)) return; // stopped while loading
    if (HlsCtor) {
      const hls = new HlsCtor({
        enableWorker: false,
        capLevelToPlayerSize: true,
        ...(window.__ff_fetchRemoteMedia ? { loader: BridgeLoader } : {}),
      });
      player.hls = hls;
      await new Promise<void>(resolve => {
        hls.on(HlsCtor.Events.MANIFEST_PARSED, () => resolve());
        hls.on(HlsCtor.Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          console.warn('[Bouncer] See more: video failed to play:', data.details, player.url);
          failVideo(video);
          resolve();
        });
        hls.attachMedia(video);
        hls.loadSource(player.url);
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = player.url;
    } else {
      failVideo(video);
    }
  })();
  return player.ready;
}

/** Plays once attached, if it's still wanted (on screen, not paused by the user). */
function playVideo(video: HTMLVideoElement, player: Player): void {
  void attachVideo(video, player).then(() => {
    if (!players.has(video) || !player.visible || player.userPaused || !video.paused) return;
    video.play().catch(() => { /* blocked or interrupted: the user can press play */ });
  });
}

function stopVideo(video: HTMLVideoElement): void {
  const player = players.get(video);
  if (!player) return;
  players.delete(video);
  preloadObserver?.unobserve(video);
  autoplayObserver?.unobserve(video);
  player.hls?.destroy();
  video.removeAttribute('src');
  video.load();
}

function failVideo(video: HTMLVideoElement): void {
  const onFail = players.get(video)?.onFail;
  stopVideo(video);
  onFail?.();
}

function autoplay(video: HTMLVideoElement, player: Player, visible: boolean): void {
  player.visible = visible;
  if (visible) {
    if (!player.userPaused && !reducedMotion()) playVideo(video, player);
  } else if (!video.paused) {
    player.autoPausing = true;
    video.pause();
  }
}

function observeVideo(video: HTMLVideoElement, player: Player): void {
  players.set(video, player);
  if (typeof IntersectionObserver === 'undefined') return;
  preloadObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      const v = entry.target as HTMLVideoElement;
      const p = players.get(v);
      if (!entry.isIntersecting || !p) continue;
      preloadObserver?.unobserve(v);
      void attachVideo(v, p);
    }
  }, { rootMargin: VIDEO_PRELOAD_MARGIN });
  autoplayObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) {
      const v = entry.target as HTMLVideoElement;
      const p = players.get(v);
      if (p) autoplay(v, p, entry.intersectionRatio >= VIDEO_AUTOPLAY_RATIO);
    }
  }, { threshold: [0, VIDEO_AUTOPLAY_RATIO] });
  preloadObserver.observe(video);
  autoplayObserver.observe(video);
}

/** A single video in place of its poster. `fallback` builds the poster
 *  version (clicks open the post) for when the video can't play. */
function renderVideo(post: Pick<BskyFeedPost, 'images' | 'isGif'> & { videoUrl: string }, fallback: () => HTMLElement): HTMLElement {
  const poster = post.images[0];
  const grid = el('div', 'bsky-x-media bsky-x-media-1 bsky-x-media-video');
  const cell = el('div', 'bsky-x-media-cell');
  cell.style.aspectRatio = String(Math.min(2, Math.max(0.75, poster.aspectRatio ?? 16 / 9)));
  const video = el('video', 'bsky-x-video');
  if (needsNativeFetch(poster.url)) void blobUrlFor(poster.url).then(u => { video.poster = u; }, () => {});
  else video.poster = poster.url;
  video.muted = true;
  video.playsInline = true;
  video.controls = !post.isGif;
  video.loop = post.isGif;
  video.preload = 'none';
  const kind = post.isGif ? 'GIF' : 'Video';
  video.setAttribute('aria-label', poster.alt ? `${kind}: ${poster.alt}` : kind);
  if (poster.alt) video.title = poster.alt;
  // Playing, pausing, seeking: the player's, not a click on the post. A GIF
  // has no controls, so a click pauses or resumes it, as on X.
  cell.addEventListener('click', e => {
    e.stopPropagation();
    if (post.isGif) {
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    }
  });
  if (post.isGif) cell.appendChild(el('span', 'bsky-x-gif-badge', 'GIF'));
  const player: Player = {
    url: post.videoUrl,
    onFail: () => { if (grid.isConnected) grid.replaceWith(fallback()); },
    hls: null,
    ready: null,
    visible: false,
    userPaused: false,
    autoPausing: false,
  };
  video.addEventListener('pause', () => {
    if (player.autoPausing) player.autoPausing = false;
    else if (!video.ended) player.userPaused = true;
  });
  video.addEventListener('play', () => {
    player.userPaused = false;
    // Pressed before the source was attached: that play() is aborted by the
    // attach, so play again once it's ready.
    if (!player.ready) void attachVideo(video, player).then(() => { if (video.paused) video.play().catch(() => {}); });
  });
  video.addEventListener('error', () => {
    if (!player.hls) failVideo(video); // hls.js reports its own errors
  });
  observeVideo(video, player);
  cell.prepend(video);
  grid.appendChild(cell);
  return grid;
}

// ==================== Image preview (Bluesky posts) ====================

/** Full-screen image viewer for a Bluesky post's photos, modeled on X's: dark
 *  backdrop, close button top-left, arrows (and arrow keys) between photos,
 *  Escape or a click outside the image closes it. Opens on the thumbnail the
 *  timeline already loaded and swaps in the full-size image once it's in. */
function openLightbox(images: BskyFeedPost['images'], start: number, from: HTMLElement): void {
  let index = start;
  const overlay = el('div', 'bsky-x-lightbox');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'Image preview');
  const image = el('img', 'bsky-x-lightbox-img');
  image.referrerPolicy = 'no-referrer';
  const button = (cls: string, label: string, d: string) => {
    const b = el('button', `bsky-x-lightbox-btn ${cls}`);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    b.appendChild(strokeIcon(d));
    return b;
  };
  const close = button('bsky-x-lightbox-close', 'Close', LIGHTBOX_ICONS.close);
  const prev = button('bsky-x-lightbox-prev', 'Previous image', LIGHTBOX_ICONS.prev);
  const next = button('bsky-x-lightbox-next', 'Next image', LIGHTBOX_ICONS.next);
  overlay.append(image, close);
  if (images.length > 1) overlay.append(prev, next);

  const show = (i: number) => {
    index = i;
    const img = images[i];
    image.alt = img.alt;
    setImageSrc(image, img.url);
    if (img.fullUrl !== img.url) {
      const full = new Image();
      full.referrerPolicy = 'no-referrer';
      full.onload = () => { if (index === i) image.src = full.src; };
      setImageSrc(full, img.fullUrl);
    }
    prev.hidden = i === 0;
    next.hidden = i === images.length - 1;
  };
  const step = (delta: number) => {
    const i = index + delta;
    if (i >= 0 && i < images.length) show(i);
  };

  const prevOverflow = document.documentElement.style.overflow;
  const dismiss = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    document.documentElement.style.overflow = prevOverflow;
    if (from.isConnected) from.focus({ preventScroll: true });
  };
  // Capture phase, so X's own keyboard shortcuts (j/k, l, …) don't act on
  // the timeline behind the preview.
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') dismiss();
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  overlay.addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.target === overlay) dismiss();
  });
  close.addEventListener('click', dismiss);
  prev.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  document.addEventListener('keydown', onKey, true);

  show(start);
  document.documentElement.style.overflow = 'hidden';
  document.body.appendChild(overlay);
  close.focus();
}

const LIGHTBOX_ICONS = {
  close: 'M6 6l12 12M18 6L6 18',
  prev: 'M15 18l-6-6 6-6',
  next: 'M9 18l6-6-6-6',
};

/** `postUrl` makes the images open a full-screen preview on click, the way a
 *  tweet's photos do: X's own photo viewer (…/status/<id>/photo/N) for X
 *  posts, Bouncer's lightbox for Bluesky ones. Without it (quoted posts,
 *  where X opens the quoted post instead) clicks fall through. A video plays
 *  in place either way (quoted ones too, as on X); one that can't play
 *  shows as its poster. */
function renderMedia(post: Pick<BskyFeedPost, 'images' | 'isVideo' | 'videoUrl' | 'isGif' | 'external'> & { source?: SeeMoreSource }, postUrl?: string): HTMLElement | null {
  const { videoUrl } = post;
  if (post.isVideo && videoUrl && post.images.length) {
    return renderVideo({ images: post.images, isGif: post.isGif, videoUrl }, () => renderMedia({ ...post, videoUrl: null }, postUrl)!);
  }
  if (post.images.length) {
    const grid = el('div', `bsky-x-media bsky-x-media-${Math.min(post.images.length, 4)}`);
    const previewable = postUrl && !post.isVideo;
    post.images.forEach((img, index) => {
      // The cell holds the tile's size and shows the skeleton while the image loads.
      const cell = el('div', 'bsky-x-media-cell');
      if (previewable) {
        cell.classList.add('bsky-x-media-previewable');
        cell.tabIndex = 0;
        cell.setAttribute('role', 'button');
        cell.setAttribute('aria-label', img.alt ? `Image: ${img.alt}` : 'Image');
        // Once the image has given up (the failed tile), clicks open the post.
        const open = () => {
          if (postUrl.startsWith('https://x.com/')) openInX(`${postUrl}/photo/${index + 1}`, cell, true);
          else openLightbox(post.images, index, cell);
        };
        cell.addEventListener('click', (e) => {
          if (!cell.querySelector('img')) return;
          e.stopPropagation();
          open();
        });
        cell.addEventListener('keydown', (e) => {
          if ((e.key !== 'Enter' && e.key !== ' ') || !cell.querySelector('img')) return;
          e.preventDefault();
          e.stopPropagation();
          open();
        });
      }
      // X-style single image: natural aspect, clamped between 3:4 and 2:1.
      if (post.images.length === 1) {
        cell.style.aspectRatio = String(Math.min(2, Math.max(0.75, img.aspectRatio ?? 16 / 9)));
      }
      const image = el('img', 'bsky-x-media-img');
      image.referrerPolicy = 'no-referrer';
      image.alt = img.alt;
      image.loading = 'lazy';
      // Keep the tile (same size and place) so the post never silently loses
      // its content; clicking it opens the post like the rest of the card.
      loadWithRetry(image, img.url, () => {
        image.replaceWith(el('div', 'bsky-x-media-failed', `Image couldn't load · open on ${SOURCE_NAME[post.source ?? 'bluesky']}`));
      });
      cell.appendChild(image);
      grid.appendChild(cell);
    });
    if (post.isVideo) grid.appendChild(el('span', 'bsky-x-play', '▶'));
    return grid;
  }
  if (post.external) {
    const card = link('bsky-x-card', post.external.uri);
    if (post.external.thumbUrl) {
      const thumb = el('img', 'bsky-x-card-thumb');
      thumb.referrerPolicy = 'no-referrer';
      loadWithRetry(thumb, post.external.thumbUrl, () => thumb.remove());
      thumb.alt = '';
      card.appendChild(thumb);
    }
    const meta = el('div', 'bsky-x-card-meta');
    meta.appendChild(el('div', 'bsky-x-card-domain', post.external.domain));
    if (post.external.title) meta.appendChild(el('div', 'bsky-x-card-title', post.external.title));
    card.appendChild(meta);
    return card;
  }
  return null;
}

// X's compact quote card: bordered box with a small avatar, the quoted
// author and time, the quoted text, and its media. Clicking it opens the
// quoted post rather than the outer one.
function renderQuote(quote: NonNullable<BskyFeedPost['quote']>): HTMLElement {
  if (quote === 'unavailable') return el('div', 'bsky-x-quote bsky-x-quote-unavailable', 'This post is unavailable.');
  const card = el('div', 'bsky-x-quote');
  card.setAttribute('role', 'link');
  const quoteIsX = quote.url.startsWith('https://x.com/');
  card.setAttribute('aria-label', `Quoted ${quoteIsX ? 'X' : 'Bluesky'} post by ${quote.authorName}`);

  const header = el('div', 'bsky-x-header bsky-x-quote-header');
  const avatar = el('span', 'bsky-x-quote-avatar');
  if (quote.avatarUrl) {
    const img = el('img', '');
    img.referrerPolicy = 'no-referrer';
    loadWithRetry(img, quote.avatarUrl, () => img.remove());
    img.alt = '';
    avatar.appendChild(img);
  }
  header.appendChild(avatar);
  header.appendChild(el('span', 'bsky-x-name', quote.authorName));
  header.appendChild(el('span', 'bsky-x-handle', `@${quote.authorHandle}`));
  header.appendChild(el('span', 'bsky-x-dot', '·'));
  const time = el('span', 'bsky-x-time', formatRelativeTime(quote.createdAt));
  if (quote.createdAt) time.title = new Date(quote.createdAt).toLocaleString();
  header.appendChild(time);
  card.appendChild(header);

  if (quote.text) card.appendChild(el('div', 'bsky-x-text bsky-x-quote-text', quote.text));
  const media = renderMedia(quote);
  if (media) card.appendChild(media);

  card.addEventListener('click', (e) => {
    if ((e.target as Element).closest('a')) return;
    if (window.getSelection()?.toString()) return;
    e.stopPropagation();
    if (quoteIsX) openInX(quote.url, card);
    else window.open(quote.url, '_blank', 'noopener');
  });
  return card;
}

/** A reply's parent, above the reply as X shows it in the timeline: same
 *  layout as a post, with a thread line from its avatar down to the
 *  reply's, and no action bar. Clicking it opens the parent. */
function renderParent(parent: BskyQuotedPost): HTMLElement {
  const isX = parent.url.startsWith('https://x.com/');
  const row = el('div', 'bsky-x-row bsky-x-parent');
  row.setAttribute('role', 'link');
  row.setAttribute('aria-label', `Replying to ${isX ? 'X' : 'Bluesky'} post by ${parent.authorName}`);
  const rail = el('div', 'bsky-x-rail');
  const avatar = link('bsky-x-avatar', parent.authorUrl);
  if (parent.avatarUrl) {
    const img = el('img', '');
    img.referrerPolicy = 'no-referrer';
    loadWithRetry(img, parent.avatarUrl, () => img.remove());
    img.alt = '';
    avatar.appendChild(img);
  }
  rail.append(avatar, el('div', 'bsky-x-thread-line'));
  row.appendChild(rail);

  const main = el('div', 'bsky-x-main bsky-x-parent-main');
  const header = el('div', 'bsky-x-header');
  header.appendChild(link('bsky-x-name', parent.authorUrl, parent.authorName));
  header.appendChild(link('bsky-x-handle', parent.authorUrl, `@${parent.authorHandle}`));
  header.appendChild(el('span', 'bsky-x-dot', '·'));
  const time = link('bsky-x-time', parent.url, formatRelativeTime(parent.createdAt));
  if (parent.createdAt) time.title = new Date(parent.createdAt).toLocaleString();
  header.appendChild(time);
  main.appendChild(header);
  if (parent.text) main.appendChild(el('div', 'bsky-x-text', parent.text));
  const media = renderMedia(parent, parent.url);
  if (media) main.appendChild(media);
  row.appendChild(main);

  row.addEventListener('click', (e) => {
    if ((e.target as Element).closest('a')) return;
    if (window.getSelection()?.toString()) return;
    e.stopPropagation();
    if (isX) openInX(parent.url, row);
    else window.open(parent.url, '_blank', 'noopener');
  });
  return row;
}

/** Opens where the See more topics are edited: in the apps, the Bouncer
 *  sheet on its See more list; on desktop, the sidebar's topic field. False
 *  when there's neither (e.g. the sidebar isn't showing). */
function editSeeMoreTopics(): boolean {
  const showSheet = typeof webkit === 'undefined' ? undefined : webkit.messageHandlers?.feedfilterShowSheet;
  if (showSheet) {
    showSheet.postMessage(JSON.stringify({ list: 'seeMore' }));
    return true;
  }
  const row = [...topicRows].find(r => r.isConnected && r.offsetParent);
  const input = row?.querySelector<HTMLTextAreaElement>('.bsky-see-more-input');
  if (!input) return false;
  input.scrollIntoView({ block: 'nearest' });
  input.focus();
  return true;
}

function renderPost(post: BskyFeedPost, hostKey: string, slot: Slot): HTMLElement {
  const root = el('div', INJECTED_CLASS);
  root.dataset.hostKey = hostKey;
  root.dataset.slot = slot;
  root.dataset.topic = post.topic;
  root.dataset.bouncerInjected = 'bluesky';
  root.dataset.source = post.source;
  root.dataset.uri = post.uri;
  placedPosts.set(root, post);
  if (post.parent) root.dataset.parentUri = post.parent.uri;
  if (post.nsfw) root.dataset.nsfw = '';
  observeImpression(root, post.uri);
  observeDwell(root);
  // Any click on it (opening it, its media, a link, "Show more") but the
  // "See more" line, which is for editing topics.
  root.addEventListener('click', e => {
    if ((e.target as Element).closest('.bsky-x-context') || clickJudged.has(post.uri)) return;
    clickJudged.add(post.uri);
    judge(post.topic, 1, 'opened');
  }, true);
  root.setAttribute('role', 'article');
  // iOS WebKit only applies :active (the press underline) under a touchstart
  // listener.
  root.addEventListener('touchstart', () => {}, { passive: true });
  const sourceName = SOURCE_NAME[post.source];
  root.setAttribute('aria-label', `${sourceName} post by ${post.authorName}`);

  // Every injected post says which network it's from: logo + name here, and
  // a badge by the author's name.
  const context = el('div', `bsky-x-context bsky-x-source-${post.source}`);
  context.appendChild(sourceLogo(post.source, 'bsky-x-context-icon'));
  context.appendChild(el('span', 'bsky-x-context-text', `From ${sourceName} · See more ${post.topic}`));
  // A click goes to where the topics are added and removed.
  context.setAttribute('role', 'button');
  context.setAttribute('aria-label', `See more ${post.topic}: edit your See more topics`);
  context.addEventListener('click', (e) => {
    if (editSeeMoreTopics()) e.stopPropagation();
  });
  root.appendChild(context);
  if (post.parent) root.appendChild(renderParent(post.parent));

  const row = el('div', 'bsky-x-row');
  const avatar = link('bsky-x-avatar', post.authorUrl);
  if (post.avatarUrl) {
    const img = el('img', '');
    img.referrerPolicy = 'no-referrer';
    loadWithRetry(img, post.avatarUrl, () => img.remove());
    img.alt = '';
    avatar.appendChild(img);
  }
  row.appendChild(avatar);

  const main = el('div', 'bsky-x-main');
  const header = el('div', 'bsky-x-header');
  const name = link('bsky-x-name', post.authorUrl, post.authorName);
  header.appendChild(name);
  const badge = el('span', `bsky-x-badge bsky-x-source-${post.source}`);
  badge.title = post.source === 'x'
    ? 'This post is from X (seen by other Bouncer users)'
    : 'This post is from Bluesky';
  badge.appendChild(sourceLogo(post.source, ''));
  header.appendChild(badge);
  header.appendChild(link('bsky-x-handle', post.authorUrl, `@${post.authorHandle}`));
  header.appendChild(el('span', 'bsky-x-dot', '·'));
  const time = link('bsky-x-time', post.url, formatRelativeTime(post.createdAt));
  if (post.createdAt) time.title = new Date(post.createdAt).toLocaleString();
  header.appendChild(time);
  main.appendChild(header);

  if (post.text) main.append(...renderFoldableText(post));
  const media = renderMedia(post, post.url);
  if (media) main.appendChild(media);
  if (post.quote) main.appendChild(renderQuote(post.quote));

  const actions = el('div', 'bsky-x-actions');
  const action = (kind: keyof typeof ICONS, count: number, label: string) => {
    const a = link(`bsky-x-action bsky-x-action-${kind}`, post.url);
    a.setAttribute('aria-label', `${label} on ${sourceName}`);
    a.appendChild(kind === 'open' ? strokeIcon(ICONS.open) : filledIcon(ICONS[kind]));
    const c = formatCount(count);
    if (c) a.appendChild(el('span', '', c));
    return a;
  };
  actions.append(
    action('reply', post.replyCount, 'Reply'),
    action('repost', post.repostCount, 'Repost'),
    action('like', post.likeCount, 'Like'),
    // A tweet's Views column, kept empty so the icons line up with it.
    el('span', 'bsky-x-action-column'),
    action('open', 0, 'Open'),
  );
  main.appendChild(actions);
  row.appendChild(main);
  root.appendChild(row);

  // Like a tweet, a click anywhere that isn't a link opens the post — but
  // not when the user is selecting text.
  // X posts open natively, in X itself, where the replies are.
  if (post.source === 'x') routeLinksInX(root);
  root.addEventListener('click', (e) => {
    if ((e.target as Element).closest('a')) return;
    if (window.getSelection()?.toString()) return;
    if (post.source === 'x') openInX(post.url, root);
    else window.open(post.url, '_blank', 'noopener');
  });
  return root;
}

// ==================== Topic input (sidebar filter box) ====================

// Cycling examples in the empty topic field. Exactly as many as the "Filter
// out" placeholder has (PLACEHOLDER_PHRASES in ui.ts), because both tracks
// run on the same ff-placeholder-scroll keyframes, which step once per item.
export const TOPIC_PLACEHOLDERS = ['optimism', 'cute animals', 'urban planning', 'space exploration', 'woodworking', 'local news',
  'birdwatching', 'people being kind', 'indie games', 'gardening', 'science breakthroughs', 'cooking'];

/** Topics to suggest: the backend's list (cached by the background), or
 *  TOPIC_PLACEHOLDERS without one; and `pickGroups`, the ones on it chosen
 *  for this user from what they like, one group per interest (none until
 *  there are some). */
export async function getTopicSuggestions(): Promise<{ topics: string[]; pickGroups: string[][] }> {
  try {
    const reply: { topics?: string[]; pickGroups?: string[][] } | undefined = await chrome.runtime.sendMessage({ type: 'getSeeMoreSuggestions' });
    if (reply?.topics?.length) return { topics: reply.topics, pickGroups: reply.pickGroups ?? [] };
  } catch (err) {
    console.warn('[Bouncer] See more suggestions failed:', err);
  }
  return { topics: TOPIC_PLACEHOLDERS, pickGroups: [] };
}

/** The cycling placeholder's items: the suggestions, topped up with the
 *  built-in examples. Always TOPIC_PLACEHOLDERS.length of them, the count the
 *  shared ff-placeholder-scroll keyframes are built for (see ui.ts). */
function placeholderTopics(suggestions: string[]): string[] {
  const seen = new Set<string>();
  return [...suggestions, ...TOPIC_PLACEHOLDERS]
    .filter(t => !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
    .slice(0, TOPIC_PLACEHOLDERS.length);
}

/** Fills the "See more …" row in an X filter box. It is built from the
 *  same pieces as the "Filter out [phrases] and [input]" sentence above it,
 *  so it reads and behaves the same: chips with Oxford commas, "and", an
 *  auto-growing field whose cycling placeholder only shows with no topics,
 *  Enter or comma to add. Its own row class instead of .filter-phrases-header
 *  keeps the filter's pause dimming off it. */
export function mountSeeMoreRow(row: HTMLElement): void {
  if (!adapter) return;
  topicRows.add(row);

  const andInput = el('span', 'filter-phrases-and-input');
  andInput.appendChild(el('span', 'filter-phrases-and', 'and'));
  const wrapper = el('span', 'filter-input-wrapper');
  const input = el('textarea', 'filter-phrases-input bsky-see-more-input');
  input.rows = 1;
  input.maxLength = MAX_SEE_MORE_TOPIC_LENGTH;
  input.setAttribute('aria-label', 'See more posts about a topic');
  const cycle = el('span', 'filter-placeholder-cycle');
  cycle.setAttribute('aria-hidden', 'true');
  // bsky-see-more-track: excluded from setKeepOnlyMode's swap of the filter
  // examples into every placeholder track.
  const track = el('span', 'filter-placeholder-track bsky-see-more-track');
  const fillTrack = (topics: string[]) =>
    track.replaceChildren(...[...topics, topics[0]].map(t => el('span', '', t)));
  fillTrack(TOPIC_PLACEHOLDERS);
  void getTopicSuggestions().then(s => fillTrack(placeholderTopics([...roundRobin(s.pickGroups), ...s.topics])));
  cycle.appendChild(track);
  wrapper.append(input, cycle);
  andInput.appendChild(wrapper);
  row.replaceChildren(el('span', 'filter-phrases-label', 'See more'), el('span', 'filter-phrases-list'), andInput);

  // Same auto-grow and "claim the whole row once it wraps" behavior as the
  // filter input (see autosizeInput in ui.ts).
  const autosize = () => {
    input.style.height = 'auto';
    const borderY = input.offsetHeight - input.clientHeight;
    input.style.height = `${input.scrollHeight + borderY}px`;
    if (input.value === '') { row.classList.remove('input-wraps'); return; }
    if (row.classList.contains('input-wraps')) return;
    const lineHeightPx = parseFloat(getComputedStyle(input).lineHeight) || 22;
    if (input.scrollHeight > lineHeightPx * 1.5) {
      row.classList.add('input-wraps');
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight + borderY}px`;
    }
  };
  const submit = (raw: string) => {
    input.value = '';
    renderTopicChips(row);
    autosize();
    void addTopic(raw);
  };
  input.addEventListener('input', () => { renderTopicChips(row); autosize(); });
  input.addEventListener('keydown', (e) => e.stopPropagation()); // keep X's keyboard shortcuts out of the field
  input.addEventListener('keypress', (e) => {
    if (e.key !== 'Enter' && e.key !== ',') return;
    e.preventDefault();
    submit(input.value);
  });
  input.addEventListener('paste', (e) => {
    const pasted = e.clipboardData?.getData('text') ?? '';
    if (!pasted.includes(',')) return;
    e.preventDefault();
    for (const t of pasted.split(',')) submit(t);
  });
  renderTopicChips(row);
}

function renderTopicChips(row: HTMLElement): void {
  const list = row.querySelector('.filter-phrases-list');
  const input = row.querySelector<HTMLTextAreaElement>('.bsky-see-more-input');
  if (!list) return;
  // Mirrors renderPhrasesInContainer in ui.ts: each chip and its trailing
  // comma share one wrapper, with a comma after every chip once there are two.
  list.replaceChildren(...topics.map(t => {
    const item = el('span', 'filter-phrase-item');
    const chip = el('span', 'filter-phrase-inline', t);
    chip.title = 'Click to remove';
    if (introTopics.has(t)) {
      chip.classList.add('bsky-see-more-loading');
      chip.setAttribute('aria-busy', 'true');
    }
    chip.addEventListener('click', () => void removeTopic(t));
    item.appendChild(chip);
    if (topics.length > 1) item.appendChild(el('span', 'filter-phrase-separator', ', '));
    return item;
  }));
  row.querySelector('.filter-placeholder-cycle')?.classList.toggle('hidden', topics.length > 0 || !!input?.value);
  const andInput = row.querySelector<HTMLElement>('.filter-phrases-and-input');
  if (andInput) andInput.style.display = topics.length >= MAX_SEE_MORE_TOPICS ? 'none' : '';
}

let lastWarm = 0;

/** Opens the backend connection ahead of a likely search (a See-more card on
 *  screen, a finger on one of its chips), so tapping a topic doesn't start
 *  with reconnecting. At most every few seconds. */
export function warmBackend(): void {
  if (Date.now() - lastWarm < 5000) return;
  lastWarm = Date.now();
  chrome.runtime.sendMessage({ type: 'warmBackend' }).catch(() => { /* no backend */ });
}

/** Adds a topic unless it's empty, already there, or the list is full.
 *  Also how the apps' sheets add one (see ios.ts). `anchor`: an element in
 *  a tweet's cell the topic was added from (with that tweet's hostKey, and
 *  `slot` 'above' when it sits above the tweet); the topic's first post is
 *  inserted right after it. */
export async function addTopic(raw: string, anchor?: HTMLElement): Promise<boolean> {
  const topic = normalizeTopic(raw);
  if (!topic) return false;
  const current = (await getStorage([SEE_MORE_TOPICS_KEY]))[SEE_MORE_TOPICS_KEY] ?? [];
  if (current.some(t => t.toLowerCase() === topic.toLowerCase())) return false;
  if (current.length >= MAX_SEE_MORE_TOPICS) return false;
  introTopics.add(topic);
  if (!showNsfw) askNsfwTopics.add(topic);
  if (anchor) introAnchors.set(topic, { card: anchor, tap: ++taps });
  await setStorage({ [SEE_MORE_TOPICS_KEY]: [...current, topic] });
  return true;
}

export async function removeTopic(topic: string): Promise<void> {
  const current = (await getStorage([SEE_MORE_TOPICS_KEY]))[SEE_MORE_TOPICS_KEY] ?? [];
  await setStorage({ [SEE_MORE_TOPICS_KEY]: current.filter(t => t !== topic) });
}
