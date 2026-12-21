// ==================== Site IDs ====================

/** Known platform adapter identifiers — derived from the PLATFORMS literal
 *  in shared/platforms.ts. Adding a new platform there automatically extends
 *  this union. Re-exported here so existing `import { SiteId } from '../types'`
 *  call sites keep working without touching every consumer. */
import type { SeenFilter } from './shared/bluesky';
import type { SiteId } from './shared/platforms';
export type { SiteId };

/** Where the filter box is rendered on a platform.
 *  - `sidebar`: Twitter-style — pinned in the right-hand column, with companion
 *    bottom and mobile variants injected as well.
 *  - `banner`: full-width strip inserted above the main feed. Used on
 *    platforms without a usable right-hand column. */
export type FilterBoxPlacement = 'sidebar' | 'banner';

/** Where a banner-style adapter wants the filter box inserted. */
export interface FilterBoxAnchor {
  parent: HTMLElement;
  insertBefore: Node | null;
}

// ==================== Core Evaluation ====================

/** Snapshot of one detector's contribution to an evaluation. Persisted in the
 *  cache so the popup can replay tabs identically on cache hits. */
export interface DetectorSnapshot {
  status: 'success' | 'error' | 'skipped';
  shouldHide?: boolean;
  reasoning?: string;
  category?: string | null;
  /** Categories this detector matched. Null/undefined means "incomplete"
   *  (e.g. API filter only returned its best match) — the filter-removal
   *  flow can't shortcut re-evaluation when any contributing detector is
   *  incomplete. */
  matches?: string[] | null;
  error?: string;
  /** Either pre-run skip reason or post-race "aborted because other detector
   *  hid first" — both render the same way in the popup. */
  skipReason?: string;
}

/** The cached verdict for a post — what parseAPIResponse produces and what gets stored. */
export interface EvaluationResult {
  shouldHide: boolean;
  reasoning: string;
  category?: string | null;
  rawResponse?: string | null;
  /** Full list of categories the classifier matched on this post, when the
   *  classifier evaluated every category in one shot (local table_yesno). Null
   *  when the classifier only surfaced its best match (API path) — in that
   *  case we can't shortcut filter-removal re-evaluation. */
  matches?: string[] | null;
  timestamp?: number;
  /** Which model produced this evaluation. */
  model?: string;
  /** Set by the background when the result came from the evaluation cache. */
  cached?: boolean;
  /** The model-visible filter phrases this verdict was computed against.
   *  A cached verdict answers for the current list only if no phrase was
   *  added since (verdictCoversPhrases); entries without it are stale. */
  phrases?: string[];
  /** Per-detector snapshots so a cache hit can rebuild the same tab UI. */
  detectorStates?: { names: string[]; map: Record<string, DetectorSnapshot> };
}

/** The post data sent to a model for evaluation. */
export interface EvaluationPostData {
  text: string;
  imageUrls: string[];
  /** The quoted tweet's images, which imageUrls also contains (the model
   *  sees them all). Lets the backend's xstream tell a quote tweet's own
   *  images from the quoted one's; never part of the prompt. */
  quotedImageUrls?: string[];
  /** Permalink of the post. Sent to the Imbue backend for logging only; never part of the prompt. */
  postUrl?: string | null;
}

// ==================== Pipeline Response ====================

/** What the pipeline returns to content scripts via chrome.runtime.sendMessage. */
export type PipelineResponse = EvaluationResult | PipelineError | PipelineRetry | null;

/** Evaluation failed — content should track for retry via error broadcasts. */
export interface PipelineError {
  error: 'auth' | 'rate_limit' | 'not_found' | 'server_error' | 'no_api_key';
  reasoning: string;
}

/** Transient signal — content should remove from processed and retry later. */
export interface PipelineRetry {
  retry: true;
  reasoning: string;
}

// ==================== Post Content ====================

/** Quoted tweet metadata, extracted from DOM or store. */
export interface QuoteContent {
  textHtml: string;
  author: string;
  handle: string;
  avatarUrl: string | null;
  timeText: string | null;
}

/** Extracted from DOM by the platform adapter. */
export interface PostContent {
  text: string;
  author: string;
  handle: string;
  avatarUrl: string | null;
  timeText: string | null;
  textHtml: string;
  quote: QuoteContent | null;
  postUrl: string | null;
  imageUrls: string[];
  /** Optional higher-quality URLs for the filtered-posts panel. `imageUrls`
   *  is what we send to the classifier (small, JPEG-guaranteed); when an
   *  adapter wants the panel to display a richer image (e.g. YouTube's
   *  hqdefault thumbnail vs. the classifier's mqdefault), it sets this.
   *  Falls back to `imageUrls` when absent. */
  displayImageUrls?: string[];
  /** The quoted tweet's images, also in imageUrls (X only). */
  quotedImageUrls?: string[];
  hasMediaContainer: boolean;
  fromStore?: boolean;
  mediaBlurred?: boolean;
  /** True when the post is a repost/retweet (resurfaced by someone other than
   *  its author). Drives the deterministic structural filters
   *  (shared/structural-filters.ts) so phrases like "no retweets" resolve
   *  without a model call. */
  isRepost?: boolean;
  /** Display text for the repost header, e.g. "Alice reposted". Taken verbatim
   *  from the DOM's socialContext header when available (locale-correct), or
   *  synthesized from the reposter's name in the store path. Rendered above
   *  the card in the filtered-posts panel. */
  repostHeader?: string | null;
  /** True when the post contains a video. Same structural-filter mechanism as
   *  `isRepost`. */
  hasVideo?: boolean;
  /** LinkedIn-only: connection degree ("1st", "2nd", "3rd+", or null when
   *  not surfaced by the post). Other adapters leave this undefined. */
  degree?: string | null;
}

/** Stored for the "filtered posts" panel — includes captured display data for re-rendering. */
export interface FilteredPost {
  /** Snapshot of the post content at the time it was filtered. */
  post: PostContent;
  /** The evaluation text string sent to the AI (for cache key / feedback). */
  evaluationText: string;
  reasoning: string;
  rawResponse: string;
  category: string | null;
  /** Full match list from a complete classifier (local table_yesno). Lets the
   *  filter-removal flow update or restore without re-running the model. Null
   *  when the classifier didn't enumerate every category (API path). */
  matches: string[] | null;
  timestamp: number;
}

// ==================== Models & Config ====================

/** A model in the catalog — covers predefined and custom models. */
export interface ModelDef {
  name: string;
  display: string;
  isFree?: boolean;
  supportsImages?: boolean;
  sizeGB?: number;
  apiKwargs?: Record<string, unknown>;
  api?: string;
}

/** A local model with backend-specific configuration. */
export interface LocalModelDef extends ModelDef {
  isLocal?: boolean;
  backend?: 'litertlm';
  extraBody?: Record<string, unknown>;
  inferenceParams?: Record<string, unknown>;
  // iOS on-device entries only — carried over from the native registry
  // (LocalInferenceService.models) via the injected __iosLocalModels global;
  // see shared/models.ts.
  sizeDisplay?: string;
  isSupportedOnThisDevice?: boolean;
  requiredRAMDisplay?: string;
  litertlmConfig?: {
    // Absolute URL to the `.litertlm` model asset.
    modelUrl: string;
    // Combined prompt + output token budget passed to mainExecutorSettings.maxNumTokens.
    maxTokens?: number;
    // Sampler knobs forwarded to SessionConfig.samplerParams. inferenceParams
    // override these per-call via the existing LocalBackend.generate(params) channel.
    topK?: number;
    // Vision input. Requires a model file that actually carries the vision
    // encoder sections — the `-web`/`-gpu` (GPU_ARTISAN) files are
    // text-only; the generic `.litertlm` runs on Backend.GPU with vision.
    // Only consulted when the model's supportsImages is true.
    vision?: {
      // Images per post; extras are dropped. GPU engines reserve embedding
      // space for this many images up front.
      maxNumImages: number;
      // Per-image vision-token budget. Also what getImageEmbedSize reports,
      // so callLocalInference can budget the context window.
      maxVisionTokensPerImage: number;
    };
  };
}

/** Typed map for PREDEFINED_MODELS — local models get extended fields. */
export interface PredefinedModelsMap {
  local: LocalModelDef[];
  iosLocal: LocalModelDef[];
  [provider: string]: (ModelDef | LocalModelDef)[];
}

/** Runtime config for making an API call. Built by processBatch from Settings + ModelDef. */
export interface APIConfig {
  apiName: string;
  modelName: string;
  apiKey?: string | null;
  apiBase?: string;
  apiKwargs?: Record<string, unknown>;
  modelConfig?: ModelDef;
}

/** Fields shared between runtime Settings and the chrome.storage.local schema. */
interface SettingsBase {
  apiKey: string;
  openaiApiKey: string;
  openaiApiBase: string;
  openrouterApiKey: string;
  requestyApiKey: string;
  geminiApiKey: string;
  anthropicApiKey: string;
  enabled: boolean;
  useEmbeddings: boolean;
  selectedModel: string;
  customModels: ModelDef[];
  predefinedModelKwargs: Record<string, Record<string, unknown>>;
  aiTextDetectionThreshold: number;
  // Threshold applied instead of aiTextDetectionThreshold when the post
  // being evaluated is a reply/comment (permalink-view posts).
  aiTextReplyDetectionThreshold: number;
  aiImageDetectionThreshold: number;
  // When false, replies on permalink (/status/<id>) pages are not
  // submitted for evaluation. The main timeline is unaffected either way.
  // Defaults to true to preserve historical behavior.
  filterReplies: boolean;
  // Per-platform master switches. Default to true so existing installs
  // keep filtering on every supported platform; the content script reads
  // the matching key based on `adapter.siteId` and skips all processing
  // when its platform's switch is off. Stored in chrome.storage.local under
  // `${siteId}Enabled` keys (see enabledStorageKey in shared/platforms.ts);
  // this map is derived from those keys at settings-read time.
  platformEnabled: Partial<Record<SiteId, boolean>>;
}

export interface Settings extends SettingsBase {
  descriptions: string[];
  /** `descriptions` minus the phrases that only engage AI detection
   *  (AiFilterIntentState.aiPhrases). The exclusion applies only on the
   *  Imbue model path — on local/BYOK models (no AI detector) this equals
   *  `descriptions`. Use this for filtering; `descriptions` remains the
   *  display/edit surface. */
  effectiveDescriptions: string[];
  /** Derived at settings-read time: the inferred "user wants AI content
   *  removed" state FOR THE SITE these settings were loaded for — true only
   *  when one of that site's own phrases was judged an AI-removal request
   *  (aiIntentActiveForSite). The sole gate for the AI text/image detectors —
   *  there is no manual toggle. Always false when getSettings was called
   *  without a siteId, and forced false while the site's filtering is paused
   *  (the pause button pauses the phrase-engaged AI detectors too). */
  aiFilterIntentActive: boolean;
  /** True when the pause flag for the requested pause scope was set. Results
   *  computed while paused are masked "don't hide" verdicts, so they must
   *  neither be read from nor written to the evaluation cache — the same post
   *  can appear on a page whose scope isn't paused. */
  filteringPaused: boolean;
}

/** Persisted judgment of which of the user's filter phrases request removal
 *  of AI-generated content — from the backend's detectAiIntent route, or a
 *  local model's equivalent judgment. Written only by
 *  src/background/ai-intent.ts; read wherever the AI-detection state is
 *  computed (pipeline, popup, content UI, iOS bridge). */
export interface AiFilterIntentState {
  /** Verbatim filter phrases judged as AI-removal requests, across ALL
   *  platforms (the judge sees the union so each phrase is judged once).
   *  AI detection engages per platform: only where the platform's own list
   *  contains one of these (aiIntentActiveForSite). On the Imbue model path
   *  these are also excluded from the tweet-filter categories (see
   *  Settings.effectiveDescriptions). */
  aiPhrases: string[];
  /** phraseSetKey of the phrase-set union the last successful intent
   *  judgment covered — lets refreshAiFilterIntent skip re-judging a set
   *  that was already judged (each set is judged once, authoritatively). */
  judgedSetKey: string | null;
  updatedAt: number;
}

export interface LocalModelStatus {
  state: 'not_downloaded' | 'downloading' | 'cached' | 'ready'
    | 'initializing' | 'error' | 'unsupported';
  progress?: number;
  text?: string;
  error?: string;
  reason?: string;
}

// ==================== Platform Adapter ====================

export interface PlatformSelectors {
  post: string;
  sidebar: string;
  sidebarContent: string;
  primaryColumn: string;
  nav: string;
  bottomBar: string;
  mutations: string;
  textContent: string;
}

export interface PlatformAdapter {
  siteId: SiteId;
  selectors: PlatformSelectors;
  /** Where to render the filter box on this platform. Defaults to `'sidebar'`
   *  when omitted, for backwards compatibility with the original Twitter adapter. */
  filterBoxPlacement?: FilterBoxPlacement;
  /** Banner-style adapters return the anchor (parent + insertBefore reference)
   *  where the banner should be inserted in the page. Sidebar-style adapters
   *  don't need this — they use `selectors.sidebar`. */
  getFilterBoxAnchor?(): FilterBoxAnchor | null;
  /** Sidebar placement: when true, `selectors.sidebarContent` is a sticky
   *  column of cards and the filter box is inserted as its first card in
   *  normal flow, instead of fixed-positioned over a wrapper. */
  sidebarInFlow?: boolean;
  /** In-flow sidebars only: the node to insert the filter box before (e.g.
   *  just after a pinned search field). Omitted → sidebarContent's first child. */
  getSidebarInsertBefore?(sidebarContent: Element): Node | null;
  extractPostContent(article: HTMLElement): PostContent;
  shouldProcessCurrentPage(): boolean;
  /** True when the current page is one of the extra pages the UI was
   *  extended to (e.g. X profiles, lists, bookmarks). These share a separate
   *  pause flag that defaults to paused, so filtering there is opt-in. Only
   *  meaningful when shouldProcessCurrentPage() is true. Omitted → always
   *  the core scope. */
  isExtendedPage?(): boolean;
  isMainPost(article: HTMLElement): boolean;
  /**
   * True when the current page is a permalink / conversation view — the
   * main post sits at the top and everything below it is replies. Used
   * by the "Filter replies/comments" toggle to gate evaluation on those
   * replies. Returns false on home / explore / search.
   */
  isPermalinkView(): boolean;
  getPostUrl(article: HTMLElement): string | null;
  getPostContentKey(article: HTMLElement): string;
  getPostContainer(article: HTMLElement): HTMLElement;
  /** True when the post in this container is joined to the one below it by
   *  a thread line (a post and its reply, both in the feed), so nothing may
   *  be inserted between them. Omitted → never. */
  threadContinuesBelow?(container: Element): boolean;
  /** Element whose ctrl+right-click opens the reasoning popup. Omitted →
   *  the article itself. */
  getContextMenuTarget?(article: HTMLElement): HTMLElement;
  hidePost(article: HTMLElement): void;
  getThemeMode(): 'light' | 'dim' | 'dark';
  extractPostContentFromStore(article: HTMLElement): Promise<PostContent | null>;
  cleanupFilteredPostHtml(tweetContent: HTMLElement, imageUrls: string[]): void;
  getShareButton(article: HTMLElement): HTMLElement | null;
  insertActionButton(article: HTMLElement, button: HTMLElement): void;
  getSearchForm(): HTMLElement | null;
}

// ==================== Pipeline Internals ====================

export interface ErrorState {
  type: 'auth' | 'rate_limit' | 'not_found' | 'server_error' | null;
  subType: string | null;
  count: number;
  apiDisplayName: string | null;
}

export interface PendingEvaluation {
  /** Per-call UUID so tab dispatch messages can be routed back to the
   *  originating article even when its postUrl is null (ads, etc.). */
  evaluationId: string;
  post: string;
  /** Raw post text without the "Author: " prefix. Used by AI text detection
   *  so the model only sees the post content, not author metadata. */
  rawText: string;
  imageUrls: string[];
  /** See EvaluationPostData.quotedImageUrls. */
  quotedImageUrls?: string[];
  resolve: (result: PipelineResponse) => void;
  cacheKey: string;
  tabId: number | undefined;
  postUrl: string | null;
  siteId: SiteId;
  /** True when the post is a reply/comment (permalink-view post). Selects
   *  the reply-specific AI-text-detection threshold. */
  isReply: boolean;
  /** Which pause flag governs this post (the page it was seen on).
   *  Omitted → 'core'. */
  pauseScope?: PauseScope;
}

// ==================== Chat Messages ====================

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
}

// ==================== Chrome Extension Messages ====================

export type ContentToBackgroundMessage =
  | { type: 'pageLoad' }
  | { type: 'evaluatePost'; evaluationId: string; post: string; rawText: string; imageUrls: string[]; quotedImageUrls?: string[]; postUrl: string | null; siteId: SiteId; isReply?: boolean; pauseScope?: PauseScope }
  // quiet: no annoyingProgress messages back to the tab (the feed check-in
  // card asks in the background; progress would drive an open trash-can tooltip).
  | { type: 'suggestAnnoyingReasons'; post: string; imageUrls: string[]; siteId?: SiteId; quiet?: boolean }
  // Whether "See more" is on for this user (rollout half, not in the experiment).
  | { type: 'getSeeMoreEnabled' }
  // Topics to suggest under "See more" (the backend's list, cached).
  | { type: 'getSeeMoreSuggestions' }
  // Open the backend connection now, ahead of a likely See-more search.
  | { type: 'warmBackend' }
  // The feed check-in card's own suggestions: topics and tones, validated.
  | { type: 'suggestCheckinReasons'; post: string; imageUrls: string[]; siteId?: SiteId }
  | { type: 'clearCache' }
  // Sent by the settings popup after the user grants an optional platform's
  // host permission; resolves once its content script is registered.
  | { type: 'syncOptionalPlatforms' }
  // Content script asking whether THIS tab should show the one-time platform
  // onboarding popup. The background answers true only for the tab opened by
  // onInstalled (or, if that tab is gone, the first tab to ask afterwards),
  // so pre-existing x.com tabs never grow a popup of their own.
  | { type: 'claimPlatformOnboarding' }
  // Firefox's in-page settings modal can't request host permissions (see the
  // platform toggles in popup/index.ts), so it asks the background to open
  // activate.html as a top-level tab for this one platform.
  | { type: 'openPlatformActivation'; siteId: SiteId }
  // Same modal reading back whether an optional platform's host permission
  // is granted, for its toggle state.
  | { type: 'checkPlatformPermission'; siteId: SiteId }
  // The user answered the experiment prompt or flipped the settings toggle.
  // The background saves `experimentOptIn` and sends it to the backend —
  // on every click, even when the answer didn't change.
  | { type: 'setExperimentOptIn'; optIn: boolean }
  | { type: 'clearSinglePost'; post: string; imageUrls: string[]; postUrl?: string | null; siteId?: SiteId }
  | { type: 'getStats' }
  // "See more <topic>": one page of Bluesky search results (BskySearchResult).
  | { type: 'fetchBlueskyPosts'; topic: string; sources: Array<'bluesky' | 'x'>; seen: SeenFilter | null; want: number }
  | { type: 'getReasoning'; post: string; imageUrls: string[]; postUrl?: string | null; siteId?: SiteId }
  | { type: 'getErrorStatus' }
  | { type: 'getAllLocalModelStatuses' }
  | { type: 'initializeLocalModel'; modelId: string }
  | { type: 'cancelLocalModelDownload'; modelId: string }
  | { type: 'preemptInference' }
  | { type: 'overrideCacheEntry'; post: string; imageUrls: string[]; shouldHide: boolean; reasoning?: string; postUrl?: string | null; siteId?: SiteId }
  | { type: 'sendFeedback'; decision: string; tweetData: { text: string; imageUrls: string[] }; reasoning?: string; rawResponse?: string; siteId?: SiteId; postUrl?: string | null }
  | { type: 'getAuthStatus' }
  | { type: 'launchAuth' }
  | { type: 'skipAuth' }
  | { type: 'appleSignIn'; idToken: string; rawNonce: string }
  | { type: 'nativeAppleSignIn' }
  | { type: 'signOut' }
  | { type: 'launchOpenRouterAuth' };

export type BackgroundToContentMessage =
  | { type: 'ping' }
  | { type: 'latencyUpdate'; isHighLatency: boolean; medianLatency: number; selectedModel: string; hasAlternativeApis: boolean }
  | { type: 'errorStatusUpdate'; errorType: string | null; subType: string | null; count: number; apiDisplayName: string | null; selectedModel: string; hasAlternativeApis: boolean }
  | { type: 'reEvaluateErrors' }
  | { type: 'queueStatusUpdate'; pendingCount: number; isLocalModel: boolean; modelInitializing: boolean }
  | { type: 'getPositions'; postUrls: string[]; evaluationIds?: string[] }
  | { type: 'processingPost'; postUrl: string }
  | { type: 'annoyingProgress'; verified: number; total: number }
  | { type: 'authStateChanged'; authenticated: boolean; isAnonymous?: boolean }
  | { type: 'guestLimitReached' }
  | { type: 'evaluationStarted'; evaluationId: string; detectorNames: string[] }
  | { type: 'detectorResponse'; evaluationId: string; detectorName: string; shouldHide?: boolean; reasoning?: string; category?: string | null; error?: string; skipped?: boolean; skipReason?: string };

// ==================== Dependency Injection ====================

export interface PlatformContext {
  adapter: PlatformAdapter;
  descriptionsKey: DescriptionKey;
  IS_IOS: boolean;
}

export interface IOSUICallbacks {
  getIOSPageContainer: () => HTMLElement | null;
  getFFFabButton: () => HTMLElement | null;
  updateIOSFilteredCount: () => void;
  renderIOSCategories: (page: HTMLElement) => void;
}

export interface PostOperations {
  findPosts: () => HTMLElement[];
  extractPostContent: (article: HTMLElement) => PostContent;
  reEvaluateAllPosts: () => void;
  processExistingPosts: () => void;
  evaluatePost: (article: HTMLElement) => Promise<void>;
  reEvaluateSinglePost: (article: HTMLElement) => Promise<void>;
}

export interface PostState {
  processedPosts: WeakSet<HTMLElement>;
  postReasonings: WeakMap<HTMLElement, { shouldHide: boolean; reasoning: string; rawResponse?: string | null; isApiError?: boolean }>;
  pendingPosts: Set<HTMLElement>;
}

export interface ContentUIDeps extends PlatformContext, IOSUICallbacks, PostOperations, PostState {
  /** Runs before the filter boxes are rebuilt after a sign-in, so See more
   *  has its answer first and the box is drawn once (content/index.ts). */
  beforeSignInRefresh?: () => Promise<void>;
}

export interface IOSDeps {
  adapter: PlatformAdapter;
  descriptionsKey: DescriptionKey;
  showSettingsModal: () => void;
  renderFilteredPostsView: (container: HTMLElement) => void;
  updateTheme: () => void;
  addFilterPhrase: (phrase: string) => Promise<boolean>;
  removeFilterPhrase: (phrase: string) => Promise<void>;
  getFilteredPosts: () => FilteredPost[];
}

// ==================== Chrome Storage Schema ====================

/** Per-site description keys, derived from SiteId. */
type DescriptionKeys = { [K in SiteId as `descriptions_${K}`]: string[] };

/** Per-platform master-switch keys, derived from SiteId. Adding a new
 *  platform automatically extends this map. */
type PlatformEnabledKeys = { [K in SiteId as `${K}Enabled`]: boolean };

/** Valid storage keys for site-specific descriptions. */
export type DescriptionKey = `descriptions_${SiteId}`;

/** Per-site flag for whether filtering (phrases + AI detectors) is paused. */
type FilteringPausedKeys = { [K in SiteId as `filteringPaused_${K}`]: boolean };

export type FilteringPausedKey = `filteringPaused_${SiteId}`;

/** Which pause flag applies: 'core' for the pages filtering originally ran on
 *  (`filteringPaused_<site>`, default unpaused), 'extended' for the pages
 *  added later (`filteringPausedExtended_<site>`, default PAUSED — absent
 *  means paused). See PlatformAdapter.isExtendedPage. */
export type PauseScope = 'core' | 'extended';

type FilteringPausedExtendedKeys = { [K in SiteId as `filteringPausedExtended_${K}`]: boolean };

/** Per-site excluded-account lists: normalized identities (see
 *  exclusionIdentity in shared/storage.ts) whose posts skip classification
 *  entirely — never evaluated, never hidden, never sent to a model. */
type ExcludedAccountsKeys = { [K in SiteId as `excludedAccounts_${K}`]: string[] };

export type ExcludedAccountsKey = `excludedAccounts_${SiteId}`;

/** Typed schema for chrome.storage.local keys. */
export type StorageSchema = SettingsBase & {
  authErrorApis: Record<string, boolean>;
  // Android settings sheet's "Debug mode" toggle (mirrored from native prefs
  // via __ff_setStorage). The sole switch for the press-and-hold reasoning
  // popup on Android, debug and release builds alike (see
  // addContextMenuHandler in content/ui.ts). Defaults to false.
  debugMode: boolean;
  // Inferred "user wants AI content removed" state, judged from the phrase
  // list (backend detectAiIntent route / local model) and re-checked only
  // when the list changes. The sole on/off control for AI detection — there
  // is no manual toggle.
  aiFilterIntent: AiFilterIntentState;
  localModelStatuses: Record<string, LocalModelStatus>;
  // Model key ("local:...") the user picked from the headline radios while
  // its weights weren't downloaded yet. The previous model keeps filtering;
  // the background flips selectedModel to this and clears it once the
  // download lands (see the localModelStatuses storage listener).
  pendingLocalModelSelection: string;
  evaluationCache: Record<string, EvaluationResult>;
  stats: { filtered: number; evaluated: number; totalCost: number };
  // Lifetime count of posts filtered while signed in anonymously. Drives the
  // guest trial gate (see GUEST_FILTER_LIMIT). Persists across sessions.
  anonFilterCount: number;
  // First-run "REMOVE AI" badge on the AI-detection sparkle. Set (permanently)
  // the first time AI detection turns on; from then on the indicator renders
  // as the plain sparkle icon.
  aiIndicatorBadgeDismissed: boolean;
  googleAuthToken: string;
  openrouterCodeVerifier: string;
  lastSeenVersion: string;
  // "Quote tweet" toggle in the why-annoying tooltip (bounce-quote flow).
  // Default false; persisted so the choice sticks across posts and sessions.
  bounceQuoteEnabled: boolean;
  // User collapsed the bottom filter pill (medium-width layout); restored on
  // the next page load.
  bottomFilterCollapsed: boolean;
  // Set by onInstalled on a fresh install; drives the one-time "Welcome to
  // Bouncer" banner and is cleared when that banner is dismissed.
  showWelcomeBanner: boolean;
  // Tweets seen while the welcome tip was showing; the tip auto-dismisses
  // once this reaches WELCOME_TIP_POST_LIMIT (content/ui.ts). Never exceeds it.
  welcomeTipPostsSeen: number;
  // Set by onInstalled on a fresh install; drives the one-time "activate
  // other platforms?" popup shown on x.com before any sign-in gating (see
  // maybeShowPlatformOnboarding in content/ui.ts). Cleared when the popup
  // is dismissed, whichever way.
  showPlatformOnboarding: boolean;
  // The one tab allowed to show the platform-onboarding popup (the tab that
  // onInstalled opened). Claimed/reassigned via the claimPlatformOnboarding
  // message; meaningless once showPlatformOnboarding is false.
  platformOnboardingTabId: number;
  // Whether the user opted into the "help make Bouncer better" experiment
  // (browser extension only). Absent = not asked yet, which is what makes
  // the opt-in popup appear for new and existing installs alike (see
  // maybeShowExperimentPrompt in content/ui.ts); the settings toggle flips
  // it afterwards.
  experimentOptIn: boolean;
  // Posts viewed toward the new-install gate on the experiment prompt.
  // Seeded to 0 by onInstalled on a fresh install; absent for installs that
  // predate the prompt, which aren't gated. Stops at the limit.
  experimentPromptPostsSeen: number;
  // Set on a fresh install: the first Home page load with See more on puts a
  // See more card above the first tweet in view, then clears it.
  seeMoreIntroPending: boolean;
  // The answer the backend last acknowledged, and for which Firebase UID.
  // A mismatch with experimentOptIn / the current UID (failed send, or a
  // sign-in change) is re-sent on the next connection.
  experimentOptInSynced: { uid: string; optIn: boolean };
  // This user's "See more" A/B arm as the backend's seeMoreArm route last
  // answered, and for which Firebase UID. Only a fallback for when the server
  // can't be reached (see isSeeMoreEnabled).
  seeMoreArm: { arm: string; uid: string; fetchedAt: number };
  /** The backend's "See more" topic suggestions, cached (see
   *  getSeeMoreSuggestions in background/index.ts). */
  seeMoreSuggestions: { topics: string[]; fetchedAt: number };
  /** The topics picked from those for this user, grouped by the interest
   *  each serves (best first within a group), and the taste digest they were
   *  picked for (see getSeeMorePicks in background/index.ts). */
  seeMorePicks: { groups: string[][]; basis: string; fetchedAt: number };
  // Durable once-per-install latch for the install-conversion landing page:
  // set the first time onInstalled 'install' opens it and never cleared, so
  // repeat 'install' events that keep storage (Chrome Repair, synthetic
  // events from embedded hosts) can't re-open it and double-count the
  // conversion. (Devices that ran the old in-extension pixel code may hold
  // this flag already — that correctly suppresses a second conversion.)
  installPixelArmed: boolean;
  // X Ads click ID (twclid), handed over by the post-install conversion page
  // on imbue.com via externally_connectable messaging (Chrome only). Sent as
  // a query param on every backend $connect while fresh (30-day attribution
  // window, gated by adClickIdTs); the backend reports an activation-level
  // ad conversion on the user's first filter job and dedupes server-side, so
  // re-sending on later connects is harmless. Absent for organic installs.
  adClickId: string;
  adClickIdTs: number;
  // LinkedIn "keep only" mode (browser extension only, not the iOS app).
  // The pipeline classifies posts against the filter phrases exactly as in
  // filter-out mode; the content script negates the verdict at the last
  // moment so matching posts are the ones that STAY in the feed. Purely a
  // frontend flag — the background never reads it.
  linkedinKeepOnly: boolean;
  // Custom accent color for Bouncer's in-feed UI, as normalized "#rrggbb"
  // hex (see src/shared/brand-color.ts). Written by the popup's "Accent
  // Color" picker; the content script applies it by overriding the
  // --bouncer-brand-rgb CSS variable. Absent or invalid values fall back to
  // the default orange defined in content.css.
  brandColor: string;
  // "Colored border on input box" popup toggle. Absent/true keeps the
  // brand-accent outline on the in-feed filter box; false swaps it for the
  // platform's native 1px card border (the content script toggles the
  // `bouncer-plain-border` class on <html>, styled in content.css). Fresh
  // installs are seeded to false by onInstalled (background/index.ts), so
  // new users default to the plain border while pre-existing installs (key
  // absent) keep the outline.
  coloredBorder: boolean;
  // Phrase list for whichever LinkedIn mode (filter-out / keep-only) is NOT
  // currently active. Each mode keeps its own list: the active one lives in
  // descriptions_linkedin as usual; switching modes swaps the two (see the
  // mode-selector click handler in content/ui.ts). Kept out of the
  // descriptions_* namespace so the pipeline and AI-intent aggregation never
  // see the inactive list.
  linkedinInactiveModePhrases: string[];
  // "See more …" topics on X: Bluesky search results for each are
  // injected into the home timeline (src/content/bluesky-see-more.ts).
  seeMoreTopics_twitter: string[];
  // At most one "See more" post per this many timeline tweets
  // (clampSeeMoreEvery); the actual rate is learned (see-more-pacing.ts).
  seeMoreEvery_twitter: number;
  // Learned "See more" engagement scores (parsePacing in see-more-pacing.ts).
  seeMorePacing_twitter: { global: { a: number; b: number }; topics: Record<string, { a: number; b: number }> };
  // Bluesky posts already seen on screen, oldest first (mergeSeenUris).
  seeMoreSeen_twitter: string[];
  // Posts liked on X, newest last (SEE_MORE_LIKED_KEY).
  seeMoreLiked_twitter: string[];
  // Where "See more" posts come from: Bluesky, X, or both (clampSeeMoreSource).
  seeMoreSource_twitter: 'bluesky' | 'x' | 'both';
  // Show adult/graphic "See more" posts (absent = off).
  seeMoreShowNsfw_twitter: boolean;
} & DescriptionKeys & PlatformEnabledKeys & FilteringPausedKeys & FilteringPausedExtendedKeys & ExcludedAccountsKeys;

// ==================== API Response Types ====================

/** Shape of an OpenAI-compatible chat completions response. */
export interface DirectAPIResponse {
  choices: Array<{
    message: { content: string };
  }>;
}

// ==================== Imbue Backend Responses ====================

/** Common envelope fields present on all Imbue WebSocket responses. */
interface ImbueResponseBase {
  processingTime: number;
  jobId: string;
}

/** Response from the filterPost / validatePhrase actions.
 *  The backend parses the LLM output server-side into shouldHide/reasoning/category. */
export interface ImbueFilterResponse extends ImbueResponseBase {
  shouldHide: boolean;
  reasoning: string | null;
  category?: string | null;
  rawResponse: string;
}

/** Response from the detectAiIntent action: a one-off judgment of the user's
 *  phrase LIST (no post involved) — requested when the list changes, never
 *  per tweet (the route is rate-limited to 60 requests/min per user). */
export interface ImbueDetectAiIntentResponse extends ImbueResponseBase {
  /** The verbatim subset of the request's `phrases` that indicate an intent
   *  to remove AI-generated content ("AI slop", "midjourney art", ...).
   *  `[]` = definitively none do. null = the backend couldn't parse the
   *  model's verdict; absent = old gateway. Both mean unknown and must never
   *  be treated as "no AI phrases". */
  aiFilterPhrases?: string[] | null;
  reasoning?: string | null;
  rawResponse: string;
}

/** Response from the blueskySearch action ("See more <topic>"): one page
 *  of the backend's semantic Bluesky index for the topic, already checked
 *  for relevance by the filter model. */
export interface ImbueBlueskySearchResponse extends ImbueResponseBase {
  /** at:// post URIs judged on-topic, best first. May be empty for a page. */
  uris: string[];
  /** Post views for URIs in `uris`, same shape as Bluesky's postView:
   *  always the X ones (nothing public can hydrate them), and the Bluesky
   *  ones too while the message stays small; the client fetches any Bluesky
   *  view that's missing from the public getPosts API. Absent from older
   *  backends. */
  posts?: unknown[];
  /** Per-source counts for this page (ranked, page, missing, candidates,
   *  kept, filter_failed), so a source that contributed nothing is visible.
   *  Absent from older backends. */
  sourceStats?: Partial<Record<'bluesky' | 'x', Record<string, number>>>;
  /** The URIs in `uris` the filter model judged NSFW (adult or graphic,
   *  from text and images): treated like NSFW-labeled posts. Absent from
   *  older backends. */
  nsfw?: string[];
  /** The whole ranking has been walked: nothing more the user hasn't seen,
   *  until new posts are indexed. Older backends send only `cursor`, null
   *  meaning the same. */
  exhausted?: boolean;
  cursor?: number | null;
}

/** Response from the suggestAnnoying action.
 *  The backend parses one category label per line from the LLM output. */
export interface ImbueSuggestResponse extends ImbueResponseBase {
  suggestions: string[];
  rawResponse: string;
}

/** Response from the detectAiText action. Confidence is in [0, 1];
 *  the threshold for "is AI" lives client-side. No rawResponse — the worker
 *  emits a score directly, not LLM text. */
export interface ImbueAiTextResponse extends ImbueResponseBase {
  confidence: number;
}

/** Response from the detectAiImage action. One p_fake score per input URL,
 *  in the same order; confidence is max(scores). No rawResponse — the
 *  worker emits scores directly. */
export interface ImbueAiImageResponse extends ImbueResponseBase {
  scores: number[];
  confidence: number;
}

/** Discriminated Imbue response — callers should narrow via the action they sent. */
export type ImbueAPIResponse = ImbueFilterResponse | ImbueSuggestResponse | ImbueAiTextResponse | ImbueAiImageResponse;
