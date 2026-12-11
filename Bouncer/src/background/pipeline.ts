// Post processing pipeline: queue, cache, error/latency state

import {
  parseAPIResponse, checkRateLimitError, checkApiError, checkAuthenticationError,
  RATE_LIMIT_TYPE_CONFIG, API_ERROR_TYPE_CONFIG, GUEST_FILTER_LIMIT,
  isAiDetectionPhrase,
} from '../shared/utils';
import { isAnonymousUser } from './auth';
import { PREDEFINED_MODELS, API_DISPLAY_NAMES, DEFAULT_MODEL } from '../shared/models';
import { buildAPIMessages, parseTableYesnoResponse } from '../shared/prompts';
import { callDirectAPI, callAnthropicAPI, callImbueAPI, callImbueAiTextDetection, callImbueAiImageDetection } from './providers';
import { runDetectors, type Detector, type DetectorResult } from './detectors';
import { callLocalInference, localEngine } from './local-model';
import { iosLocalClassify, iosLocalGenerate, iosLocalAiTextDetect } from './ios-local-bridge';
import { getStorage, setStorage, removeStorage, getDescriptions, getFilteringPaused, clampThreshold, clampImageThreshold, clampReplyThreshold, aiIntentActiveForSite, DEFAULT_AI_TEXT_DETECTION_THRESHOLD, DEFAULT_AI_IMAGE_DETECTION_THRESHOLD } from '../shared/storage';
import { canJudgeAiIntent } from './ai-intent';
import { STRUCTURAL_FILTER_SITES, structuralFilterKind } from '../shared/structural-filters';
import { AI_TEXT_DETECTOR_CATEGORIES, AI_IMAGE_DETECTOR_CATEGORIES } from '../shared/filter-removal';
import { PLATFORMS, enabledStorageKey } from '../shared/platforms';
export { DEFAULT_AI_TEXT_DETECTION_THRESHOLD, DEFAULT_AI_IMAGE_DETECTION_THRESHOLD };
import type {
  EvaluationResult, PipelineResponse, PipelineError, PendingEvaluation,
  ErrorState, Settings, APIConfig, ChatMessage, BackgroundToContentMessage, LocalModelDef,
  SiteId, DetectorSnapshot, PauseScope,
} from '../types';

// ==================== Constants ====================

// Resolved at build time (esbuild define) — same flag ui.ts uses to gate the
// sign-out button. Gates debug detail in user-facing reasoning strings.
const IS_DEV_BUILD = (process.env.BOUNCER_ENV || '').toLowerCase() === 'dev';

const CACHE_SIZE = 500; // Increased for persistent storage
const BATCH_DELAY_MS = 1000; // Wait time to collect posts before sending batch
const MAX_CONCURRENT_BATCHES = 100; // Allow parallel batch processing

// Latency tracking
const LATENCY_WINDOW_SIZE = 5;
const LATENCY_THRESHOLD_SECONDS = 8;

// Error retry
const RATE_LIMIT_RETRY_INTERVAL_MS = 60000; // 1 minute


// Queue backlog
export const QUEUE_BACKLOG_THRESHOLD = 5;


// Posts shorter than this aren't sent to the AI-text detector. Short text
// produces unreliable scores and burns quota. Main posts need more words than
// replies/comments, which are naturally short.
const AI_TEXT_DETECTION_MIN_WORDS_MAIN = 20;
const AI_TEXT_DETECTION_MIN_WORDS_REPLY = 10;

// Word count using ICU word-boundary segmentation (Unicode UAX #29). Counts
// word-like segments — handles contractions ("don't" → 1), hyphenated forms
// ("well-known" → 1), URLs sensibly, and CJK / Thai dictionary segmentation.
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
function countWords(text: string): number {
  if (!text) return 0;
  let n = 0;
  for (const seg of wordSegmenter.segment(text)) if (seg.isWordLike) n++;
  return n;
}

// =============================================================================
// Multi-detector orchestration helpers used by processBatch.
// =============================================================================

interface TabPlanEntry {
  name: string;
  willRun: boolean;
  skipReason?: string;
}

// Why AI detection won't run for a given post (or null if it will). Priority:
// toggle off → post too short. Auth is handled at WS handshake time (Google
// token on Chrome, App Check on iOS); we mirror the filter detector and let
// any handshake failure surface through the existing auth-error banner
// rather than gating per-post here.
function computeAiSkipReason(
  aiToggleOn: boolean,
  rawText: string,
  useIosLocalAiText: boolean,
  isReply: boolean,
): string | null {
  // Cloud AI text detection is Imbue-only (callImbueAiTextDetection), so
  // open-source builds without the Imbue backend skip it — except on the
  // iosLocal path, where the detector runs entirely on-device.
  if (!useIosLocalAiText && process.env.HAS_IMBUE_BACKEND !== 'true') return 'AI detection requires Imbue backend';
  if (!aiToggleOn) return 'AI detection disabled';
  const minWords = isReply ? AI_TEXT_DETECTION_MIN_WORDS_REPLY : AI_TEXT_DETECTION_MIN_WORDS_MAIN;
  const wc = countWords(rawText);
  if (wc < minWords) {
    return `Post too short (${wc} words; need ${minWords})`;
  }
  return null;
}

// Why AI image detection won't run for a given post (or null if it will).
// Mirrors computeAiSkipReason: backend gate → toggle → per-post content gate.
function computeAiImageSkipReason(
  aiImageToggleOn: boolean,
  imageUrls: string[],
): string | null {
  if (process.env.HAS_IMBUE_BACKEND !== 'true') return 'AI detection requires Imbue backend';
  if (!aiImageToggleOn) return 'AI image detection disabled';
  if (imageUrls.length === 0) return 'No images on this post';
  return null;
}

// The full per-post plan. Always three entries so the popup is consistent. A
// detector that can't run gets a skipReason instead of a willRun=true flag.
function buildTabPlan(
  filterEnabled: boolean,
  aiSkipReason: string | null,
  aiImageSkipReason: string | null,
): TabPlanEntry[] {
  return [
    {
      name: 'filter',
      willRun: filterEnabled,
      skipReason: filterEnabled ? undefined : 'No filter phrases configured',
    },
    {
      name: 'aiText',
      willRun: !aiSkipReason,
      skipReason: aiSkipReason ?? undefined,
    },
    {
      name: 'aiImage',
      willRun: !aiImageSkipReason,
      skipReason: aiImageSkipReason ?? undefined,
    },
  ];
}

// Send the initial evaluationStarted + per-skipped detectorResponse messages
// and seed the snapshots map so cache writes capture skipped state too.
function dispatchInitialTabs(
  tabId: number,
  evaluationId: string,
  tabPlan: TabPlanEntry[],
): Map<string, DetectorSnapshot> {
  const snapshots = new Map<string, DetectorSnapshot>();
  if (tabPlan.length === 0) return snapshots;

  void sendToTab(tabId, {
    type: 'evaluationStarted',
    evaluationId,
    detectorNames: tabPlan.map(t => t.name),
  });
  for (const entry of tabPlan) {
    if (!entry.willRun) {
      snapshots.set(entry.name, { status: 'skipped', skipReason: entry.skipReason });
      void sendToTab(tabId, {
        type: 'detectorResponse',
        evaluationId,
        detectorName: entry.name,
        skipped: true,
        skipReason: entry.skipReason,
      });
    }
  }
  return snapshots;
}

// Run the detector race, mirror each settle to live tab updates, and capture
// each settle into the snapshots map for cache persistence. Also marks any
// detector that didn't finish (because a sibling hid first) as aborted.
async function runDetectorsAndCaptureSnapshots(
  detectors: Detector[],
  snapshots: Map<string, DetectorSnapshot>,
  tabId: number,
  evaluationId: string,
): Promise<DetectorResult> {
  const result = await runDetectors(detectors, {
    onResponse: (detName, value, error) => {
      if (value) {
        snapshots.set(detName, {
          status: 'success',
          shouldHide: value.shouldHide,
          reasoning: value.reasoning,
          category: value.category ?? null,
          matches: value.matches ?? null,
        });
      } else if (error) {
        snapshots.set(detName, { status: 'error', error: error.message });
      }
      void sendToTab(tabId, {
        type: 'detectorResponse',
        evaluationId,
        detectorName: detName,
        ...(value && {
          shouldHide: value.shouldHide,
          reasoning: value.reasoning,
          category: value.category ?? null,
        }),
        ...(error && { error: error.message }),
      });
    },
  });
  for (const det of detectors) {
    if (!snapshots.has(det.name)) {
      snapshots.set(det.name, {
        status: 'skipped',
        skipReason: 'Aborted (other detector hid first)',
      });
    }
  }
  return result;
}

// Construct the live detector list from settings + per-post gates. Filter is
// index 0 (highest priority); AI is index 1 when it'll actually run. When the
// user has selected the iosLocal on-device model, the aiText detector goes
// through `iosLocalAiTextDetect` (LoRA + classifier head running locally)
// instead of the imbue WebSocket worker — same toggle that already routes
// phrase filtering to the device.
function buildLiveDetectors(args: {
  filterEnabled: boolean;
  aiEnabled: boolean;
  aiImageEnabled: boolean;
  runFilter: () => Promise<DetectorResult>;
  rawText: string;
  imageUrls: string[];
  aiThreshold: number;
  aiImageThreshold: number;
  useIosLocalAiText: boolean;
}): Detector[] {
  const detectors: Detector[] = [];
  if (args.filterEnabled) {
    detectors.push({ name: 'filter', promise: args.runFilter() });
  }
  if (args.aiEnabled) {
    detectors.push({
      name: 'aiText',
      promise: (async (): Promise<DetectorResult> => {
        // AI detection sees only the post content — no "Author: " prefix.
        let confidence: number;
        if (args.useIosLocalAiText) {
          const localResp = await iosLocalAiTextDetect(args.rawText);
          confidence = localResp.aiConfidence;
        } else {
          const aiResp = await callImbueAiTextDetection(
            { text: args.rawText, imageUrls: args.imageUrls },
          );
          confidence = aiResp.confidence;
        }
        const isAi = confidence >= args.aiThreshold;
        const source = args.useIosLocalAiText ? 'on-device' : 'cloud';
        // The model's probability is debug info — dev builds only.
        const detail = IS_DEV_BUILD
          ? `${source}, probability ${(confidence * 100).toFixed(0)}%`
          : source;
        return {
          shouldHide: isAi,
          reasoning: isAi
            ? `Text looks like AI (${detail})`
            : `Text doesn't look like AI (${detail})`,
          category: isAi ? 'Looks like AI text' : null,
          matches: isAi ? ['Looks like AI text'] : null,
          rawResponse: null,
        };
      })(),
    });
  }
  if (args.aiImageEnabled) {
    detectors.push({
      name: 'aiImage',
      promise: (async (): Promise<DetectorResult> => {
        const aiResp = await callImbueAiImageDetection(args.imageUrls);
        const isAi = aiResp.confidence >= args.aiImageThreshold;
        const detail = IS_DEV_BUILD
          ? ` (probability ${(aiResp.confidence * 100).toFixed(0)}%)`
          : '';
        return {
          shouldHide: isAi,
          reasoning: isAi
            ? `Image looks like AI${detail}`
            : `Images don't look like AI${detail}`,
          category: isAi ? 'Looks like AI image' : null,
          matches: isAi ? ['Looks like AI image'] : null,
          rawResponse: null,
        };
      })(),
    });
  }
  return detectors;
}

// Union matches across every hide-asserting detector. Null when any
// contributor was "incomplete" (matches == null), e.g. an API filter that
// only surfaced its single best category — there's no way to know which
// other rules would have fired, so we can't shortcut filter-removal
// re-evaluation later. Otherwise returns a de-duped array (empty → null).
export function aggregateMatches(snapshots: Map<string, DetectorSnapshot>): string[] | null {
  const out: string[] = [];
  for (const snap of snapshots.values()) {
    if (snap.status !== 'success' || !snap.shouldHide) continue;
    if (snap.matches == null) return null;
    for (const m of snap.matches) {
      if (!out.includes(m)) out.push(m);
    }
  }
  return out.length > 0 ? out : null;
}

// Build a stable detectorStates blob from a tab plan + accumulated snapshots,
// suitable for persisting on EvaluationResult.
function buildDetectorStates(
  tabPlan: TabPlanEntry[],
  snapshots: Map<string, DetectorSnapshot>,
): EvaluationResult['detectorStates'] {
  if (tabPlan.length === 0) return undefined;
  return {
    names: tabPlan.map(t => t.name),
    map: Object.fromEntries(snapshots),
  };
}


// Map API names to their corresponding settings key for API key lookup
const API_KEY_SETTINGS: Record<string, keyof Settings> = {
  openrouter: 'openrouterApiKey',
  requesty: 'requestyApiKey',
  openai: 'openaiApiKey',
  gemini: 'geminiApiKey',
  anthropic: 'anthropicApiKey'
};

// ==================== Pipeline State ====================

export let evaluationCache = new Map<string, EvaluationResult>();
let batchTimeout: ReturnType<typeof setTimeout> | null = null;
let inFlightBatches = 0; // Counter for concurrent batch processing
let cacheLoaded = false;

// Per-tab queue management
const tabQueues = new Map<number, PendingEvaluation[]>();      // tabId -> array of queue items
const tabPendingKeys = new Map<number, Set<string>>(); // tabId -> Set of cacheKeys
const tabDuplicateResolvers = new Map<number, Map<string, Array<(result: PipelineResponse) => void>>>(); // tabId -> Map<cacheKey, [resolve]>
let activeTabId: number | null = null;

// Latency tracking for warning banner
const latencyWindow: number[] = [];

// Unified error state
export let errorState: ErrorState = {
  type: null,           // 'auth' | 'rate_limit' | 'not_found' | 'server_error' | null
  subType: null,        // rate limit provider: 'openrouter_credits' | 'gemini_free_tier' | 'generic'
  count: 0,             // number of tracked error posts
  apiDisplayName: null   // for auth errors: provider display name
};
let errorRetryTimeout: ReturnType<typeof setTimeout> | null = null;
let serverErrorRetried = false; // Track whether we've already done a one-time retry for transient server errors

// Track last broadcast state to avoid spamming updates
let lastQueueBroadcastState = { pendingCount: 0, modelInitializing: false };

// Tab set reference (set from index.ts)
let activeContentTabsRef: Set<number> | null = null;

// ==================== Initialization ====================

export function initPipeline(tabs: Set<number>): void {
  activeContentTabsRef = tabs;
}

// ==================== Per-tab queue management ====================

// Update active tab. Clears inference queue (stale closures) and schedules batch for new tab.
export function setActiveTab(tabId: number | null): void {
  console.log('[Bouncer][diag] setActiveTab: prev=', activeTabId, 'new=', tabId, 'hasQueue=', tabId !== null && tabQueues.has(tabId), 'queueLen=', tabId !== null ? tabQueues.get(tabId)?.length : 'n/a');
  activeTabId = tabId;
  localEngine.clearQueue();
  if (tabId !== null && tabQueues.has(tabId) && tabQueues.get(tabId)!.length > 0) {
    scheduleBatch();
  }
}

// Enqueue a post for a specific tab. Returns true if the cacheKey was already queued (duplicate).
// Duplicates are NOT added to the queue array — their resolve callbacks are stored separately
// and called when the original item completes, avoiding redundant processing cycles.
export function enqueuePost(tabId: number, item: PendingEvaluation): boolean {
  if (!tabQueues.has(tabId)) {
    tabQueues.set(tabId, []);
    tabPendingKeys.set(tabId, new Set());
    tabDuplicateResolvers.set(tabId, new Map());
  }
  const keys = tabPendingKeys.get(tabId)!;
  const isDuplicate = keys.has(item.cacheKey);
  if (isDuplicate) {
    // Store resolver to be called when the original item completes
    const dupes = tabDuplicateResolvers.get(tabId)!;
    if (!dupes.has(item.cacheKey)) dupes.set(item.cacheKey, []);
    dupes.get(item.cacheKey)!.push(item.resolve);
    return true;
  }
  keys.add(item.cacheKey);
  tabQueues.get(tabId)!.push(item);
  return false;
}

// A verdict still answers for `phrases` iff no phrase was added since it was
// computed: an added phrase could match, while a removed one only matters for
// posts it hid, which the content script's filter-removal flow re-checks.
// Checked wherever a verdict is about to be used, so correctness doesn't
// depend on when the storage listener runs relative to evaluation requests.
export function verdictCoversPhrases(verdict: { phrases?: string[] }, phrases: string[]): boolean {
  if (!Array.isArray(verdict.phrases)) return false;
  const norm = (p: string) => p.trim().toLowerCase();
  const had = new Set(verdict.phrases.map(norm));
  return phrases.every(p => had.has(norm(p)));
}

// Check if a cacheKey is pending in a specific tab's queue.
export function isKeyPending(tabId: number, cacheKey: string): boolean {
  const keys = tabPendingKeys.get(tabId);
  return keys ? keys.has(cacheKey) : false;
}

// Resolve an item AND any duplicate resolvers waiting on the same cacheKey.
function resolveWithDuplicates(tabId: number, item: PendingEvaluation, result: PipelineResponse): void {
  console.log('[Bouncer][diag] resolveWithDuplicates: tab=', tabId, 'evalId=', item.evaluationId, 'resultKind=', result === null ? 'null' : Object.keys(result).slice(0, 3).join(','));
  item.resolve(result);
  const dupes = tabDuplicateResolvers.get(tabId);
  if (dupes && item.cacheKey && dupes.has(item.cacheKey)) {
    for (const resolve of dupes.get(item.cacheKey)!) {
      resolve(result);
    }
    dupes.delete(item.cacheKey);
  }
}

// Clear a specific tab's queue — resolved items are silently dropped (null).
export function clearTabQueue(tabId: number): void {
  const queue = tabQueues.get(tabId);
  if (queue) {
    for (const item of queue) {
      resolveWithDuplicates(tabId, item, null);
    }
    tabQueues.delete(tabId);
    tabPendingKeys.delete(tabId);
    tabDuplicateResolvers.delete(tabId);
  }
}

// ==================== Broadcast helpers ====================

// Send a typed message to a single tab
export function sendToTab(tabId: number, message: BackgroundToContentMessage): Promise<unknown> {
  return chrome.tabs.sendMessage(tabId, message);
}

// Replay a cached evaluation as per-tab messages so the popup looks the same
// for cache hits as for fresh runs. New entries with `detectorStates` replay
// exactly; legacy entries get synthesized two-tab output where the cached
// reasoning is attributed to the right detector by category.
export function replayDetectorStates(tabId: number, evaluationId: string, evalResult: EvaluationResult): void {
  if (evalResult.detectorStates) {
    const { names, map } = evalResult.detectorStates;
    void sendToTab(tabId, { type: 'evaluationStarted', evaluationId, detectorNames: names });
    for (const name of names) {
      const snap = map[name];
      if (!snap) continue;
      void sendToTab(tabId, {
        type: 'detectorResponse',
        evaluationId,
        detectorName: name,
        ...(snap.status === 'success' && {
          shouldHide: snap.shouldHide,
          reasoning: snap.reasoning,
          category: snap.category ?? null,
        }),
        ...(snap.status === 'error' && { error: snap.error }),
        ...(snap.status === 'skipped' && { skipped: true, skipReason: snap.skipReason }),
      });
    }
    return;
  }

  // Legacy entry without per-detector state. Show three tabs and attribute the
  // cached reasoning to whichever detector likely produced it (by category).
  // Legacy cache entries predate aiImage so the winner can only be aiText or filter.
  // Old cache entries carry the former "AI-generated" labels; match both.
  const isAi = AI_TEXT_DETECTOR_CATEGORIES.includes(evalResult.category ?? '')
    || AI_IMAGE_DETECTOR_CATEGORIES.includes(evalResult.category ?? '');
  const winnerName = AI_IMAGE_DETECTOR_CATEGORIES.includes(evalResult.category ?? '')
    ? 'aiImage'
    : (isAi ? 'aiText' : 'filter');
  const detectorNames = ['filter', 'aiText', 'aiImage'];
  void sendToTab(tabId, { type: 'evaluationStarted', evaluationId, detectorNames });
  void sendToTab(tabId, {
    type: 'detectorResponse',
    evaluationId,
    detectorName: winnerName,
    shouldHide: evalResult.shouldHide,
    reasoning: evalResult.reasoning,
    category: evalResult.category ?? null,
  });
  for (const otherName of detectorNames) {
    if (otherName === winnerName) continue;
    void sendToTab(tabId, {
      type: 'detectorResponse',
      evaluationId,
      detectorName: otherName,
      skipped: true,
      skipReason: 'No detail available (cached before tabs were added)',
    });
  }
}

// Generic helper to broadcast messages to all tabs with active content scripts
function broadcastToTabs(message: BackgroundToContentMessage): void {
  const tabs = activeContentTabsRef;
  if (!tabs) return;
  for (const tabId of tabs) {
    void sendToTab(tabId, message);
  }
}

// ==================== Settings helper ====================

// Get user settings
// siteId is optional - if provided, fetches site-specific descriptions.
// pauseScope picks which of the site's pause flags masks them.
export async function getSettings(siteId?: SiteId, pauseScope: PauseScope = 'core'): Promise<Settings> {
  const descriptionsKey = siteId ? `descriptions_${siteId}` as const : undefined;
  // Per-platform `${id}Enabled` storage keys come from the registry — no
  // need to extend this list when a new platform is added.
  const platformEnabledKeys = PLATFORMS.map(p => enabledStorageKey(p.id));
  const settingsKeys = [
    'apiKey', 'openaiApiKey', 'openaiApiBase', 'openrouterApiKey', 'requestyApiKey', 'geminiApiKey',
    'anthropicApiKey', 'enabled', 'useEmbeddings', 'selectedModel',
    'customModels', 'predefinedModelKwargs', 'aiTextDetectionThreshold',
    'aiTextReplyDetectionThreshold', 'aiImageDetectionThreshold',
    'aiFilterIntent',
    'filterReplies',
    ...platformEnabledKeys,
  ] as const;
  const [data, descriptions, paused] = await Promise.all([
    getStorage([...settingsKeys]),
    descriptionsKey ? getDescriptions(descriptionsKey) : Promise.resolve([] as string[]),
    siteId ? getFilteringPaused(siteId, pauseScope) : Promise.resolve(false)
  ]);
  const platformEnabled: Partial<Record<SiteId, boolean>> = {};
  for (const p of PLATFORMS) {
    platformEnabled[p.id] = data[enabledStorageKey(p.id)] !== false;
  }

  // Phrases judged as AI-removal requests ("AI slop") engage the AI
  // detectors on models where the NL AI-detection system is live
  // (canJudgeAiIntent: Imbue, desktop-local, iOS on-device) — exclude them
  // from the filter categories there so they don't also hide human posts
  // *about* AI. On BYOK models the AI detector never engages, so the
  // phrases keep acting as ordinary filters. Old-shape state (no aiPhrases
  // array) yields no exclusion. Deterministic AI-detection phrases (the seed
  // phrase, bare "AI" — isAiDetectionPhrase) are excluded by construction,
  // not by verdict — they must never act as filter categories, not even
  // during the instant before refreshAiFilterIntent records them in aiPhrases.
  const selectedModel = data.selectedModel || DEFAULT_MODEL;
  const aiPhrases = Array.isArray(data.aiFilterIntent?.aiPhrases)
    ? data.aiFilterIntent.aiPhrases : [];
  let effectiveDescriptions = descriptions;
  if (canJudgeAiIntent(selectedModel)) {
    const aiKeys = new Set(aiPhrases.map(p => p.trim().toLowerCase()));
    effectiveDescriptions = descriptions.filter(d =>
      !aiKeys.has(d.trim().toLowerCase()) && !isAiDetectionPhrase(d));
  }
  // Structural phrases ("reposts", "quote tweets", "videos") are resolved
  // deterministically in the content script from adapter-extracted post
  // attributes — exclude them from the model's category list so it can't
  // overzealously hide posts merely *about* videos or reposts.
  if (siteId && STRUCTURAL_FILTER_SITES.has(siteId)) {
    effectiveDescriptions = effectiveDescriptions.filter(d => structuralFilterKind(d) === null);
  }

  return {
    apiKey: data.apiKey || '',
    openaiApiKey: data.openaiApiKey || '',
    openaiApiBase: data.openaiApiBase || '',
    openrouterApiKey: data.openrouterApiKey || '',
    requestyApiKey: data.requestyApiKey || '',
    geminiApiKey: data.geminiApiKey || '',
    anthropicApiKey: data.anthropicApiKey || '',
    enabled: data.enabled !== false,
    // When the user pauses filtering, present empty description lists to
    // the pipeline so the filterEnabled gate short-circuits. Storage still
    // holds the real list — only the runtime view is masked.
    descriptions: paused ? [] : descriptions,
    effectiveDescriptions: paused ? [] : effectiveDescriptions,
    useEmbeddings: data.useEmbeddings || false,
    selectedModel,
    customModels: data.customModels || [],
    predefinedModelKwargs: data.predefinedModelKwargs || {},
    aiTextDetectionThreshold: clampThreshold(data.aiTextDetectionThreshold),
    aiTextReplyDetectionThreshold: clampReplyThreshold(data.aiTextReplyDetectionThreshold),
    aiImageDetectionThreshold: clampImageThreshold(data.aiImageDetectionThreshold),
    // Per-site: only this site's own phrases can engage its detectors.
    // False when getSettings is called without a siteId (descriptions is
    // empty then) — those callers never read this field. Pause masks this
    // too: AI detection is engaged by filter phrases, so pausing the
    // phrases pauses the AI detectors along with them.
    aiFilterIntentActive: paused ? false : aiIntentActiveForSite(data, descriptions),
    filterReplies: data.filterReplies !== false,
    platformEnabled,
    filteringPaused: paused
  };
}

// ==================== Error state management ====================

// Broadcast unified error status to all tabs
export async function broadcastErrorStatus(): Promise<void> {
  const settings = await getSettings();
  const hasAlternativeApis = !!(settings.openaiApiKey || settings.geminiApiKey || settings.openrouterApiKey || settings.requestyApiKey || settings.anthropicApiKey);

  const status: BackgroundToContentMessage = {
    type: 'errorStatusUpdate',
    errorType: errorState.type,
    subType: errorState.subType,
    count: errorState.count,
    apiDisplayName: errorState.apiDisplayName,
    selectedModel: settings.selectedModel,
    hasAlternativeApis
  };
  broadcastToTabs(status);
}

// Reset error state and broadcast
// Only clears the auth error for the current model's provider, preserving errors for other providers
export async function clearErrorState(): Promise<void> {
  const settings = await getSettings();
  if (settings.selectedModel && settings.selectedModel !== 'imbue') {
    const [apiName] = settings.selectedModel.split(':');
    const data = await getStorage(['authErrorApis']);
    const authErrorApis = { ...(data.authErrorApis || {}) };
    if (authErrorApis[apiName]) {
      delete authErrorApis[apiName];
      await setStorage({ authErrorApis });
    }
  }
  errorState = { type: null, subType: null, count: 0, apiDisplayName: null };
  serverErrorRetried = false;
  if (errorRetryTimeout) {
    clearTimeout(errorRetryTimeout);
    errorRetryTimeout = null;
  }
  await broadcastErrorStatus();
}

// Trigger re-evaluation of error posts in content scripts
export async function triggerErrorRetry(): Promise<void> {
  if (errorState.count === 0) return;
  errorState.count = 0;
  errorState.type = null;
  errorState.subType = null;
  errorState.apiDisplayName = null;
  serverErrorRetried = false;
  if (errorRetryTimeout) {
    clearTimeout(errorRetryTimeout);
    errorRetryTimeout = null;
  }
  // Don't clear authErrorApis here - auth errors persist per-provider
  // They get cleared when the provider succeeds (clearErrorState) or when its API key changes
  await broadcastErrorStatus();
  broadcastToTabs({ type: 'reEvaluateErrors' });
}

// Schedule auto-retry for rate limit errors
function scheduleAutoRetry(): void {
  if (errorRetryTimeout) {
    clearTimeout(errorRetryTimeout);
  }

  errorRetryTimeout = setTimeout(() => {
    if (errorState.count > 0 && errorState.type === 'rate_limit') {
      triggerErrorRetry().catch(() => {});
    }
  }, RATE_LIMIT_RETRY_INTERVAL_MS);
}

// ==================== Latency tracking ====================

function recordLatency(seconds: number): void {
  latencyWindow.push(seconds);
  if (latencyWindow.length > LATENCY_WINDOW_SIZE) {
    latencyWindow.shift();
  }
  broadcastLatencyStatus().catch(() => {});
}

function getMedianLatency(): number {
  if (latencyWindow.length === 0) return 0;
  const sorted = [...latencyWindow].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function isHighLatency(): boolean {
  // Only trigger if we have enough samples and median is above threshold
  return latencyWindow.length >= 3 && getMedianLatency() > LATENCY_THRESHOLD_SECONDS;
}

export function getMedianLatencyValue(): number {
  return getMedianLatency();
}

export function getLatencySampleCount(): number {
  return latencyWindow.length;
}

async function broadcastLatencyStatus(): Promise<void> {
  const settings = await getSettings();
  const hasAlternativeApis = !!(settings.openaiApiKey || settings.geminiApiKey || settings.openrouterApiKey || settings.requestyApiKey || settings.anthropicApiKey);

  const status: BackgroundToContentMessage = {
    type: 'latencyUpdate',
    isHighLatency: isHighLatency(),
    medianLatency: getMedianLatency(),
    selectedModel: settings.selectedModel,
    hasAlternativeApis
  };
  broadcastToTabs(status);
}

// ==================== Queue status ====================

// Broadcast queue status to all tabs (for local model backlog warning)
export async function broadcastQueueStatus(): Promise<void> {
  const settings = await getSettings();
  const isLocalModel = settings.selectedModel?.startsWith('local:');
  // Use active tab's pending keys for accurate count of unique pending posts
  const activeKeys = activeTabId !== null ? tabPendingKeys.get(activeTabId) : null;
  const pendingCount = activeKeys ? activeKeys.size : 0;

  // Check if model is initializing
  let modelInitializing = false;
  if (isLocalModel) {
    const modelId = settings.selectedModel.split(':')[1];
    modelInitializing = localEngine.isInitializing() ||
      (!localEngine.isModelLoaded(modelId) && pendingCount > 0);
  }

  // Only broadcast if state actually changed
  if (pendingCount === lastQueueBroadcastState.pendingCount &&
      modelInitializing === lastQueueBroadcastState.modelInitializing) {
    return;
  }

  lastQueueBroadcastState = { pendingCount, modelInitializing };

  const status: BackgroundToContentMessage = {
    type: 'queueStatusUpdate',
    pendingCount,
    isLocalModel: !!isLocalModel,
    modelInitializing
  };
  broadcastToTabs(status);
}

// ==================== Cache ====================

// Load cache from persistent storage on startup
export async function loadCache(): Promise<void> {
  if (cacheLoaded) return;
  try {
    const data = await getStorage(['evaluationCache']);
    if (data.evaluationCache && typeof data.evaluationCache === 'object') {
      evaluationCache = new Map(Object.entries(data.evaluationCache));
    }
    cacheLoaded = true;
  } catch {
    cacheLoaded = true;
  }
}

// Save cache to persistent storage. Serializing all ~500 entries (a MB or
// more) after every single evaluation is pure churn on a fast-scrolled feed,
// so writes are coalesced onto a short trailing timer. Losing the last few
// seconds of cache on a rare SW kill just means re-evaluating those posts.
const SAVE_CACHE_DEBOUNCE_MS = 3000;
let saveCacheTimer: ReturnType<typeof setTimeout> | null = null;

async function writeCacheNow(): Promise<void> {
  try {
    const cacheObj = Object.fromEntries(evaluationCache);
    await setStorage({ evaluationCache: cacheObj });
  } catch (err) {
    console.error('Failed to save cache:', err);
  }
}

// `immediate` is for explicit user mutations (overrides, single-post clears)
// that must survive even an unlucky SW suspension.
export async function saveCache(immediate = false): Promise<void> {
  if (immediate) {
    if (saveCacheTimer !== null) {
      clearTimeout(saveCacheTimer);
      saveCacheTimer = null;
    }
    await writeCacheNow();
    return;
  }
  if (saveCacheTimer !== null) return;
  saveCacheTimer = setTimeout(() => {
    saveCacheTimer = null;
    void writeCacheNow();
  }, SAVE_CACHE_DEBOUNCE_MS);
}

export async function clearEvaluationCache(): Promise<void> {
  // Cancel any pending debounced write so it can't re-persist entries that
  // were just cleared.
  if (saveCacheTimer !== null) {
    clearTimeout(saveCacheTimer);
    saveCacheTimer = null;
  }
  evaluationCache.clear();
  await removeStorage('evaluationCache');
}

// ==================== Viewport prioritization ====================

// Prioritize pending posts by their distance to viewport center
// Requests current positions from content scripts and sorts the queue
async function prioritizeByViewportDistance(queue: PendingEvaluation[]): Promise<void> {
  if (queue.length === 0) return;

  // Group pending posts by tabId. Track postUrls for normal tweets and
  // evaluationIds for posts without a permalink (ads, etc.) so the content
  // script can still locate the article and report a viewport distance —
  // otherwise ads always sort to the bottom of the queue regardless of
  // where they actually are on screen.
  const postsByTab = new Map<number | undefined, { postUrls: string[]; evaluationIds: string[] }>();
  queue.forEach(item => {
    if (!postsByTab.has(item.tabId)) {
      postsByTab.set(item.tabId, { postUrls: [], evaluationIds: [] });
    }
    const entry = postsByTab.get(item.tabId)!;
    if (item.postUrl) {
      entry.postUrls.push(item.postUrl);
    } else {
      entry.evaluationIds.push(item.evaluationId);
    }
  });

  // Request positions from each tab
  const positionPromises: Promise<{ tabId: number | undefined; positions: Record<string, number> }>[] = [];
  for (const [tabId, { postUrls, evaluationIds }] of postsByTab) {
    positionPromises.push(
      chrome.tabs.sendMessage(tabId!, { type: 'getPositions', postUrls, evaluationIds })
        .then((response: { positions?: Record<string, number> } | undefined) => ({ tabId, positions: response?.positions || {} }))
        .catch(() => {
          return { tabId, positions: {} };
        })
    );
  }

  const results = await Promise.all(positionPromises);

  // Combined distance map: keyed by postUrl OR evaluationId. The content
  // script reports both flavors in the same `positions` record, so a single
  // lookup works for tweets and ads alike.
  const distanceMap = new Map<string, number>();
  for (const { positions } of results) {
    for (const [key, distance] of Object.entries(positions)) {
      distanceMap.set(key, distance);
    }
  }

  // Sort by distance (closest first), posts not found in DOM go to end
  const distanceOf = (item: PendingEvaluation): number => {
    const key = item.postUrl ?? item.evaluationId;
    return distanceMap.get(key) ?? Infinity;
  };
  queue.sort((a, b) => distanceOf(a) - distanceOf(b));

}


// ==================== Error classification ====================

// Classify an error message into a type using priority ordering: auth > rate_limit > api_error.
// apiName is needed to determine if auth errors should be checked (excluded for imbue/local).
// Returns { errorType, subType } where both may be null if no pattern matches.
export function classifyError(errorMessage: string, apiName: string): { errorType: ErrorState['type']; subType: string | null } {
  // Auth errors only apply to external API providers
  if (apiName !== 'imbue' && apiName !== 'local' && checkAuthenticationError(errorMessage)) {
    return { errorType: 'auth', subType: null };
  }

  const rateLimitCheck = checkRateLimitError(errorMessage);
  if (rateLimitCheck.isRateLimited) {
    return { errorType: 'rate_limit', subType: rateLimitCheck.type };
  }

  const apiErrorCheck = checkApiError(errorMessage);
  if (apiErrorCheck.isApiError) {
    return { errorType: apiErrorCheck.type as ErrorState['type'], subType: null };
  }

  return { errorType: null, subType: null };
}

// ==================== Batch processing ====================

// Process a batch of posts
async function processBatch(): Promise<void> {
  console.log('[Bouncer][diag] processBatch entered; activeTabId=', activeTabId, 'inFlight=', inFlightBatches);
  batchTimeout = null; // Clear timeout first, before any early returns

  if (activeTabId === null) return;

  if (inFlightBatches >= MAX_CONCURRENT_BATCHES) {
    // Max concurrent batches reached, schedule another batch for later
    const activeQueue = tabQueues.get(activeTabId);
    if (activeQueue && activeQueue.length > 0) {
      batchTimeout = setTimeout(() => { processBatch().catch(err => console.error('[Pipeline] processBatch failed:', err)); }, BATCH_DELAY_MS);
    }
    return;
  }

  // Capture tab ID before any async work
  const batchTabId = activeTabId;
  const pendingEvaluations = tabQueues.get(batchTabId);
  const pendingKeys = tabPendingKeys.get(batchTabId);

  if (!pendingEvaluations || pendingEvaluations.length === 0) return;

  inFlightBatches++;

  const settings = await getSettings(pendingEvaluations[0]?.siteId, pendingEvaluations[0]?.pauseScope);
  const isLocalModel = settings.selectedModel?.startsWith('local:');
  const isIosLocalModel = settings.selectedModel?.startsWith('iosLocal:');

  // Local models serialize inference, so limit to 1 in-flight batch to ensure
  // viewport prioritization stays fresh (re-sorted before each dequeue).
  // Don't schedule a deferred retry here — the current in-flight batch will
  // call scheduleBatch() when it completes, which re-sorts by viewport.
  if ((isLocalModel || isIosLocalModel) && inFlightBatches > 1) {
    inFlightBatches--;
    return;
  }

  // For local models (WebGPU or iOS Gemma), prioritize posts closest to viewport
  // center — both serialize to one in-flight inference, so order matters.
  if ((isLocalModel || isIosLocalModel) && pendingEvaluations.length > 0) {
    await prioritizeByViewportDistance(pendingEvaluations);
  }

  // Grab one post from the queue (re-check length — async ops above may have drained it)
  if (pendingEvaluations.length === 0) {
    inFlightBatches--;
    return;
  }
  const item = pendingEvaluations.shift()!;
  if (item.cacheKey) pendingKeys!.delete(item.cacheKey);
  broadcastQueueStatus().catch(err => console.error('[Queue] Broadcast failed:', err));

  // Handle disabled case
  if (!settings.enabled) {
    resolveWithDuplicates(batchTabId, item, { shouldHide: false, reasoning: 'Filtering is disabled' });
    inFlightBatches--;
    return;
  }

  // Filter and AI detection are independent gating mechanisms. Even when both
  // are off we still flow through the tab-dispatch logic below so the popup
  // always shows two tabs (both marked skipped).
  // effectiveDescriptions excludes AI-detection phrases on the Imbue path —
  // a user whose only phrase is "AI slop" gets the AI detectors, not a
  // filter that hides human posts about AI slop.
  const filterEnabled = !!(settings.effectiveDescriptions && settings.effectiveDescriptions.length > 0);
  // AI detection is driven solely by the inferred "user wants AI content
  // removed" state (see ai-intent.ts) — natural language, no manual toggle.
  const aiToggleOn = settings.aiFilterIntentActive;
  const aiImageToggleOn = settings.aiFilterIntentActive;

  // Check cache. Use the key computed at enqueue time (cacheKeyFor) rather than
  // recomputing — for YouTube that key is video-id based, not text+image.
  const imageUrls = item.imageUrls || [];
  const cacheKey = item.cacheKey;
  const cachedVerdict = evaluationCache.get(cacheKey);
  if (!settings.filteringPaused && cachedVerdict
      && verdictCoversPhrases(cachedVerdict, settings.effectiveDescriptions)) {
    const cached = cachedVerdict;
    replayDetectorStates(batchTabId, item.evaluationId, cached);
    resolveWithDuplicates(batchTabId, item, { ...cached, cached: true });
    inFlightBatches--;
    if (pendingEvaluations.length > 0) scheduleBatch();
    return;
  }

  const postData = { text: item.post, imageUrls, postUrl: item.postUrl, ...(item.quotedImageUrls?.length ? { quotedImageUrls: item.quotedImageUrls } : {}) };
  // Phrases routed to the AI detectors rather than the classifier (see
  // effectiveDescriptions). Sent to the Imbue backend for logging only.
  const aiCategories = settings.descriptions.filter(d => !settings.effectiveDescriptions.includes(d));
  const startTime = Date.now();

  // Even with no filter phrases configured, still send the tweet to our
  // servers (with empty categories) so we capture feed contents for
  // analytics. Fire-and-forget — the result is discarded and no UI
  // indicators are shown. Only runs when the Imbue backend is wired up
  // at build time; open-source builds skip this telemetry.
  if (
    process.env.HAS_IMBUE_BACKEND === 'true'
    && !filterEnabled
    // Pause masks the phrase list to empty, which makes !filterEnabled true —
    // without this check, pausing would CAUSE telemetry rather than stop it.
    && !settings.filteringPaused
    && settings.selectedModel === 'imbue'
  ) {
    void callImbueAPI(postData, [], 'filterPost', aiCategories).catch(err =>
      console.warn('[Bouncer] Empty-filter tweet send failed:', (err as Error).message)
    );
  }

  // Build API config (only used when the filter path runs)
  let apiConfig: APIConfig;

  if (process.env.HAS_IMBUE_BACKEND === 'true' && settings.selectedModel === 'imbue') {
    apiConfig = { modelName: 'imbue', apiName: 'imbue', apiKey: null };
  } else if (isLocalModel) {
    const modelName = settings.selectedModel.split(':')[1];
    const modelConfig = PREDEFINED_MODELS.local?.find(m => m.name === modelName) || {} as LocalModelDef;
    apiConfig = { modelName, apiName: 'local', modelConfig };
  } else if (settings.selectedModel?.startsWith('iosLocal:')) {
    const modelName = settings.selectedModel.split(':')[1];
    const modelConfig = PREDEFINED_MODELS.iosLocal?.find(m => m.name === modelName) || {} as LocalModelDef;
    apiConfig = { modelName, apiName: 'iosLocal', apiKey: null, modelConfig };
  } else {
    const [apiName, ...nameParts] = settings.selectedModel.split(':');
    const modelName = nameParts.join(':');
    const apiKey = (settings[API_KEY_SETTINGS[apiName]] as string) || null;
    apiConfig = { modelName, apiName, apiKey };

    if (apiName === 'openai' && settings.openaiApiBase) {
      apiConfig.apiBase = settings.openaiApiBase;
    }

    let apiKwargs: Record<string, unknown> = {};
    const predefinedModels = PREDEFINED_MODELS[apiName] || [];
    const predefinedModel = predefinedModels.find(m => m.name === modelName);
    if (predefinedModel) {
      if (settings.selectedModel in settings.predefinedModelKwargs) {
        apiKwargs = { ...settings.predefinedModelKwargs[settings.selectedModel] };
      } else if (predefinedModel.apiKwargs) {
        apiKwargs = { ...predefinedModel.apiKwargs };
      }
    }
    const customModel = settings.customModels.find(m => m.api === apiName && m.name === modelName);
    if (customModel?.apiKwargs) apiKwargs = customModel.apiKwargs;
    if (Object.keys(apiKwargs).length > 0) apiConfig.apiKwargs = apiKwargs;
  }

  try {
    let result: DetectorResult;

    // The user-selected filter pipeline. Returns whether the user's filter rules apply.
    const runFilter = async (): Promise<DetectorResult> => {
      if (isLocalModel) {
        const postUrl = item.postUrl;
        const onInferenceStart = postUrl
          ? () => { void sendToTab(batchTabId, { type: 'processingPost', postUrl }); }
          : undefined;
        return await callLocalInference(postData, settings.effectiveDescriptions, apiConfig.modelConfig as LocalModelDef | null, apiConfig.modelName, { onInferenceStart });
      } else if (apiConfig.apiName === 'iosLocal') {
        return await iosLocalClassify(postData, settings.effectiveDescriptions, apiConfig.modelConfig as LocalModelDef | null);
      } else if (apiConfig.apiName === 'imbue') {
        const imbueResponse = await callImbueAPI(postData, settings.effectiveDescriptions, 'filterPost', aiCategories);
        return {
          shouldHide: imbueResponse.shouldHide,
          reasoning: imbueResponse.reasoning || 'No reasoning provided',
          category: imbueResponse.category || null,
          // API only surfaces its best match — flag as incomplete so phrase
          // removal still triggers a full re-evaluation for these posts.
          matches: null,
          rawResponse: imbueResponse.rawResponse || null,
        };
      } else if (apiConfig.apiName === 'anthropic') {
        const messages = buildAPIMessages(postData, settings.effectiveDescriptions);
        const rawContent = await callAnthropicAPI(messages, apiConfig);
        return { ...parseAPIResponse(rawContent), matches: null, rawResponse: rawContent };
      } else {
        const messages = buildAPIMessages(postData, settings.effectiveDescriptions);
        const rawContent = await callDirectAPI(messages, apiConfig);
        return { ...parseAPIResponse(rawContent), matches: null, rawResponse: rawContent };
      }
    };

    // Per-post detector orchestration. Three logical phases: plan tabs and
    // dispatch their initial state to the content script; build the live
    // detector list; race them and capture snapshots for cache persistence.
    const aiSkipReason = computeAiSkipReason(aiToggleOn, item.rawText, apiConfig.apiName === 'iosLocal', item.isReply);
    const aiEnabled = !aiSkipReason;

    const aiImageSkipReason = computeAiImageSkipReason(aiImageToggleOn, imageUrls);
    const aiImageEnabled = !aiImageSkipReason;

    const tabPlan = buildTabPlan(filterEnabled, aiSkipReason, aiImageSkipReason);
    const snapshots = dispatchInitialTabs(batchTabId, item.evaluationId, tabPlan);

    const detectors = buildLiveDetectors({
      filterEnabled,
      aiEnabled,
      aiImageEnabled,
      runFilter,
      rawText: item.rawText,
      imageUrls,
      // Replies/comments use their own (typically lower) threshold.
      aiThreshold: item.isReply ? settings.aiTextReplyDetectionThreshold : settings.aiTextDetectionThreshold,
      aiImageThreshold: settings.aiImageDetectionThreshold,
      // The on-device aiText path depends on linear_v3_head.bin, which was
      // trained on E4B last-token logits — E2B shares the vocab dim so it
      // would run but produce garbage confidences. Route only E4B locally.
      useIosLocalAiText: apiConfig.apiName === 'iosLocal',
    });

    if (detectors.length === 0) {
      // Nothing to run — tabs were already dispatched as skipped above.
      result = tabPlan.length > 0
        ? { shouldHide: false, reasoning: `All detectors skipped: ${tabPlan.map(t => `${t.name} (${t.skipReason})`).join(', ')}` }
        : { shouldHide: false, reasoning: 'AI detection unavailable (signed out) and no filter phrases set.' };
    } else {
      result = await runDetectorsAndCaptureSnapshots(
        detectors,
        snapshots,
        batchTabId,
        item.evaluationId,
      );
    }

    // wall = this post's full evaluation (detectors + image fetch), measured
    // from dequeue; infer = the local model's generate() alone, absent for
    // cloud models (whose network wall time is the meaningful number anyway).
    const evalSec = ((Date.now() - startTime) / 1000).toFixed(2);
    const inferPart = result.inferenceTime != null ? ` infer=${result.inferenceTime.toFixed(2)}s` : '';
    console.log(`[Eval] shouldHide=${result.shouldHide}, category="${result.category}", wall=${evalSec}s${inferPart}, reasoning="${result.reasoning?.substring(0, 80)}"`);

    // Union the matches from every hide-asserting detector. If any of them is
    // "incomplete" (matches == null — e.g. API filter that only returned its
    // top match) the union is also incomplete, since we don't know what other
    // rules would have fired. The content-side filter-removal flow uses
    // matches to skip re-evaluation when the answer is already determined.
    const aggregatedMatches = aggregateMatches(snapshots);

    const evalResult: EvaluationResult = {
      shouldHide: result.shouldHide,
      reasoning: result.reasoning,
      category: result.category || null,
      matches: aggregatedMatches,
      rawResponse: result.rawResponse || null,
      model: settings.selectedModel || 'unknown',
      timestamp: Date.now(),
      phrases: settings.effectiveDescriptions,
      detectorStates: buildDetectorStates(tabPlan, snapshots),
    };

    // Phrases added while this post was being classified: the verdict doesn't
    // answer the current list, so neither cache nor deliver it. Put the item
    // back on its queue (its resolver and any duplicates' stay registered) to
    // be classified against the list as it is now.
    const latest = await getSettings(item.siteId, item.pauseScope);
    if (!verdictCoversPhrases(evalResult, latest.effectiveDescriptions)) {
      const currentQueue = tabQueues.get(batchTabId);
      const currentKeys = tabPendingKeys.get(batchTabId);
      if (currentQueue && currentKeys) {
        currentQueue.unshift(item);
        if (item.cacheKey) currentKeys.add(item.cacheKey);
      } else {
        resolveWithDuplicates(batchTabId, item, null);
      }
      inFlightBatches--;
      scheduleBatch();
      return;
    }

    // Update cache — but not with verdicts computed against paused (masked)
    // settings, which would leak "don't hide" onto pages that aren't paused.
    if (!settings.filteringPaused) {
      evaluationCache.set(cacheKey, evalResult);
      if (evaluationCache.size > CACHE_SIZE) {
        const firstKey = evaluationCache.keys().next().value;
        if (firstKey !== undefined) evaluationCache.delete(firstKey);
      }
    }

    // Update stats
    const statsData = await getStorage(['stats', 'anonFilterCount']);
    const stats = statsData.stats || { filtered: 0, evaluated: 0, totalCost: 0 };
    stats.evaluated++;
    if (evalResult.shouldHide) {
      stats.filtered++;
    }
    await setStorage({ stats });

    // Guest trial: count posts filtered while signed in anonymously, lifetime
    // across all sessions. iOS is permanently anonymous by design (App Check)
    // and has no Google sign-in path, so it's excluded. Local models are also
    // excluded — they run on-device without the Imbue backend, and the trial
    // notice advertises them as unlimited. When the guest crosses the limit,
    // prompt every content tab to sign in.
    const isIOS = typeof window !== 'undefined'
      && typeof (window as unknown as Record<string, unknown>).__ff_getAppCheckToken === 'function';
    if (evalResult.shouldHide && !isIOS && !isLocalModel && isAnonymousUser()) {
      const prev = statsData.anonFilterCount || 0;
      const next = prev + 1;
      await setStorage({ anonFilterCount: next });
      if (prev < GUEST_FILTER_LIMIT && next >= GUEST_FILTER_LIMIT) {
        broadcastToTabs({ type: 'guestLimitReached' });
      }
    }

    await saveCache();

    const wallTime = ((Date.now() - startTime) / 1000).toFixed(2);
    const latencyTime = isLocalModel && result.inferenceTime != null ? result.inferenceTime : parseFloat(wallTime);
    recordLatency(latencyTime);

    // Successful evaluation — clear error state and re-evaluate stuck error posts
    if (errorState.type) {
      await clearErrorState();
      broadcastToTabs({ type: 'reEvaluateErrors' });
    }
    resolveWithDuplicates(batchTabId, item, evalResult);
  } catch (error) {
    // Handle inference preempted (user scrolled past) — re-queue and process next
    if ((error as Error).message === 'Inference preempted') {
      const currentQueue = tabQueues.get(batchTabId);
      const currentKeys = tabPendingKeys.get(batchTabId);
      if (currentQueue && currentKeys) {
        currentQueue.push(item);
        if (item.cacheKey) currentKeys.add(item.cacheKey);
      } else {
        resolveWithDuplicates(batchTabId, item, null);
      }
      inFlightBatches--;
      scheduleBatch(); // Re-sort by viewport and process the now-visible post
      return;
    }

    // Handle inference queue cleared (tab switch) — re-queue item to original tab
    if ((error as Error).message === 'Inference queue cleared') {
      const currentQueue = tabQueues.get(batchTabId);
      const currentKeys = tabPendingKeys.get(batchTabId);

      // Only re-queue if the tab's queue is the SAME object we shifted from.
      // If it was deleted (tab closed) or replaced (page reload), resolve gracefully.
      if (currentQueue === pendingEvaluations && currentKeys) {
        currentQueue.push(item);
        if (item.cacheKey) currentKeys.add(item.cacheKey);
      } else {
        resolveWithDuplicates(batchTabId, item, null);
      }
      inFlightBatches--;
      return; // setActiveTab handles scheduling for the new tab
    }

    console.error('Inference error:', error);

    const classified = classifyError((error as Error).message, apiConfig.apiName);
    const errorType = classified.errorType;
    const subType = classified.subType;
    let reasoning = (error as Error).message;

    if (errorType === 'auth') {
      const displayName = API_DISPLAY_NAMES[apiConfig.apiName] || apiConfig.apiName;
      errorState.apiDisplayName = displayName;
      const authData = await getStorage(['authErrorApis']);
      const authErrorApis = { ...(authData.authErrorApis || {}) };
      authErrorApis[apiConfig.apiName] = true;
      await setStorage({ authErrorApis });
    } else if (errorType === 'rate_limit') {
      const typeConfig = RATE_LIMIT_TYPE_CONFIG[subType!];
      reasoning = typeConfig?.reasoning || 'Rate limited - will retry when model is switched or after 1 minute of inactivity';
    } else if (errorType === 'not_found' || errorType === 'server_error') {
      const typeConfig = API_ERROR_TYPE_CONFIG[errorType];
      reasoning = typeConfig?.message || `API error: ${(error as Error).message}`;
    }

    if (errorType) {
      errorState.type = errorType;
      errorState.subType = subType;
      errorState.count++;
      broadcastErrorStatus().catch(err => console.error('[Error] Broadcast failed:', err));

      if (errorType === 'rate_limit') {
        scheduleAutoRetry();
      } else if (errorType === 'server_error' && !serverErrorRetried) {
        serverErrorRetried = true;
        setTimeout(() => {
          if (errorState.count > 0 && errorState.type === 'server_error') {
            triggerErrorRetry().catch(err => console.error('[Error] triggerErrorRetry failed:', err));
          }
        }, 5000);
      }
    }

    const errorResult: PipelineError = { error: errorType || 'server_error', reasoning };
    resolveWithDuplicates(batchTabId, item, errorResult);
  }

  inFlightBatches--;

  // Clean up empty tab queue entries to prevent memory leak over long sessions
  const batchQueue = tabQueues.get(batchTabId);
  if (batchQueue && batchQueue.length === 0) {
    tabQueues.delete(batchTabId);
    tabPendingKeys.delete(batchTabId);
    tabDuplicateResolvers.delete(batchTabId);
  }

  // Process next post if there are more pending in the active tab
  const activeQueue = activeTabId !== null ? tabQueues.get(activeTabId) : null;
  if (activeQueue && activeQueue.length > 0) {
    scheduleBatch();
  }
}

// Schedule processing for the next pending post
export function scheduleBatch(): void {
  if (batchTimeout) {
    console.log('[Bouncer][diag] scheduleBatch: already scheduled, returning');
    return;
  }
  if (activeTabId === null) {
    console.log('[Bouncer][diag] scheduleBatch: activeTabId is null — items will sit unresolved until setActiveTab runs');
    return;
  }

  const activeQueue = tabQueues.get(activeTabId);
  if (!activeQueue || activeQueue.length === 0) {
    console.log('[Bouncer][diag] scheduleBatch: no queue or empty queue for activeTabId=', activeTabId);
    return;
  }

  console.log('[Bouncer][diag] scheduleBatch: invoking processBatch, queueLen=', activeQueue.length);
  processBatch().catch(err => console.error('[Pipeline] processBatch failed:', err));
}

// ==================== Settings change handling ====================

// Drain in-flight pipeline state without touching the cache. Used when we want in-flight
// and queued classifications to be retried against fresh settings while keeping cached
// classifications intact.
function flushPipelineQueues(reason: string): void {
  if (batchTimeout) {
    clearTimeout(batchTimeout);
    batchTimeout = null;
  }
  for (const [tabId, queue] of tabQueues.entries()) {
    const result: PipelineResponse = { retry: true as const, reasoning: reason };
    for (const queueItem of queue) {
      resolveWithDuplicates(tabId, queueItem, result);
    }
    tabQueues.delete(tabId);
    tabPendingKeys.delete(tabId);
    tabDuplicateResolvers.delete(tabId);
  }
  localEngine.clearQueue();
  broadcastQueueStatus().catch(err => console.error('[Queue] Broadcast failed:', err));
  inFlightBatches = 0;
}

// Called from index.ts when settings change to reset pipeline state.
// Model changes wipe the entire cache (classifications from a prior model are meaningless);
// API-key changes just flush queues and retry errored posts. Phrase edits are handled
// separately and never reach this path.
export async function handleSettingsChange(changes: Record<string, chrome.storage.StorageChange>): Promise<void> {
  flushPipelineQueues('Settings changed, re-evaluating...');

  // Model changes invalidate everything. AI-detection changes (thresholds,
  // AI-phrase set changes) also invalidate: cached verdicts were computed
  // with a different detector set and filter-category set, and the content
  // script re-evaluates on these changes expecting fresh results, not cache
  // hits. (The caller only routes aiFilterIntent changes here when the
  // AI-phrase set actually changed — judgedSetKey-only bookkeeping writes
  // never reach this path.)
  if (changes.selectedModel
      || changes.aiTextDetectionThreshold
      || changes.aiTextReplyDetectionThreshold
      || changes.aiImageDetectionThreshold
      || changes.aiFilterIntent) {
    await clearEvaluationCache();
  }

  if ((changes.selectedModel || changes.openaiApiKey || changes.geminiApiKey || changes.openrouterApiKey || changes.requestyApiKey || changes.anthropicApiKey) && errorState.count > 0) {
    triggerErrorRetry().catch(err => console.error('[Error] triggerErrorRetry failed:', err));
  }
}

// Handle page load: clear pending evaluations for a specific tab
export function handlePageLoad(tabId: number): void {
  clearTabQueue(tabId);
  if (tabId === activeTabId) {
    localEngine.clearQueue();
  }
}

// ==================== Suggest annoying reasons ====================

// Validate a single filter phrase by running the post through the actual filter model
async function validateFilterPhrase(postText: string, imageUrls: string[], phrase: string, settings: Settings): Promise<boolean> {
  const postData = { text: postText, imageUrls: imageUrls || [] };
  const isLocalModel = settings.selectedModel?.startsWith('local:');
  const isIosLocalModel = settings.selectedModel?.startsWith('iosLocal:');

  if (process.env.HAS_IMBUE_BACKEND === 'true' && settings.selectedModel === 'imbue') {
    // Deliberately NOT recorded into the aiFilterIntent state: this screens a
    // single *candidate* suggestion the user hasn't added (and may never add).
    // If they do add it, the descriptions-change probe in ai-intent.ts
    // re-derives intent from the real phrase set.
    const imbueResponse = await callImbueAPI(postData, [phrase], 'validatePhrase');
    return imbueResponse.shouldHide === true;
  } else if (isLocalModel) {
    const modelName = settings.selectedModel.split(':')[1];
    const modelConfig = PREDEFINED_MODELS.local?.find(m => m.name === modelName) || {} as LocalModelDef;
    const localResult = await callLocalInference(postData, [phrase], modelConfig, modelName, { priority: 1 });
    return localResult.shouldHide === true;
  } else if (isIosLocalModel) {
    const iosModelName = settings.selectedModel.split(':')[1];
    const iosModelConfig = PREDEFINED_MODELS.iosLocal?.find(m => m.name === iosModelName) ?? null;
    const result = await iosLocalClassify(postData, [phrase], iosModelConfig);
    return result.shouldHide === true;
  } else {
    const [apiName, ...nameParts] = settings.selectedModel.split(':');
    const modelName = nameParts.join(':');
    const apiKey = (settings[API_KEY_SETTINGS[apiName]] as string) || null;
    const apiConfig: APIConfig = { modelName, apiName, apiKey };
    if (apiName === 'openai' && settings.openaiApiBase) {
      apiConfig.apiBase = settings.openaiApiBase;
    }
    const messages = buildAPIMessages(postData, [phrase]);
    const callFn = apiName === 'anthropic' ? callAnthropicAPI : callDirectAPI;
    const rawContent = await callFn(messages, apiConfig);
    const parsed = parseAPIResponse(rawContent);
    return parsed.shouldHide === true;
  }
}

// Generate candidate filter phrases using the configured model
async function generateCandidatePhrases(postText: string, imageUrls: string[], count: number, rejectPhrases: string[], settings: Settings): Promise<string[]> {
  const isLocalModel = settings.selectedModel?.startsWith('local:');
  const isIosLocalModel = settings.selectedModel?.startsWith('iosLocal:');

  const rejected = rejectPhrases.length > 0
    ? ` Do NOT suggest any of these: ${rejectPhrases.join(', ')}.`
    : '';

  const hasImages = imageUrls && imageUrls.length > 0;
  const imageNote = hasImages ? ' Consider BOTH the text and any attached images when suggesting categories.' : '';
  const simpleSystemPrompt = `Given a social media post, suggest exactly ${count} filter phrases (1-3 words each) that someone might add to hide posts like this one because it is annoying, obnoxious, or unpleasant. Each phrase must still work as a category: if another model were asked "does this post relate to [phrase]?", it would say yes. Favor phrases that name what is irritating about the post — its negative tone, behavior, or tactic — and make them as specific as possible. Focus on the tone rather than the content. At most one phrase may be a plain topic (like "crypto" or "politics"); every other phrase must carry a clearly negative connotation. Only use an example if it genuinely fits the post.${imageNote}${rejected} Output ONLY the ${count} phrases, one per line, nothing else.`;
  let result: string[];

  if (process.env.HAS_IMBUE_BACKEND === 'true' && settings.selectedModel === 'imbue') {
    const postData = { text: postText, imageUrls: imageUrls || [] };
    const imbueResponse = await callImbueAPI(postData, undefined, 'suggestAnnoying');
    const suggestions = imbueResponse.suggestions || [];
    result = suggestions.slice(0, count);
  } else if (isLocalModel) {
    // Local models don't support image inputs — use text only
    const modelName = settings.selectedModel.split(':')[1];
    await localEngine.ensureLoaded(modelName);
    const rawText = await localEngine.generate([
      { role: 'system', content: simpleSystemPrompt },
      { role: 'user', content: postText }
    ], 150, { priority: 1, temperature: 0.7 });
    // Strip list numbering, bullet markers, and markdown emphasis — greedy
    // decoding on the local Gemma reliably formats the labels as a markdown
    // list, and leftover `**`/backticks would pollute the filter phrase.
    result = rawText.split('\n')
      .map(l => l.replace(/^\d+[.)-]\s*/, '').replace(/^[-*•]\s+/, '').replace(/[*_`"]/g, '').trim())
      .filter(l => l && l.length <= 40 && !l.startsWith('<'))
      .slice(0, count);
  } else if (isIosLocalModel) {
    // Freeform generation over the native bridge — same prompt and markdown
    // cleanup as the desktop local branch above. Text only: the on-device
    // generation path doesn't take images.
    const modelName = settings.selectedModel.split(':')[1];
    const rawText = await iosLocalGenerate(simpleSystemPrompt, postText, {
      maxOutputTokens: 150,
      modelName,
    });
    result = rawText.split('\n')
      .map(l => l.replace(/^\d+[.)-]\s*/, '').replace(/^[-*•]\s+/, '').replace(/[*_`"]/g, '').trim())
      .filter(l => l && l.length <= 40 && !l.startsWith('<'))
      .slice(0, count);
  } else {
    const [apiName, ...nameParts] = settings.selectedModel.split(':');
    const modelName = nameParts.join(':');
    const apiKey = (settings[API_KEY_SETTINGS[apiName]] as string) || null;
    const apiConfig: APIConfig = { modelName, apiName, apiKey };
    if (apiName === 'openai' && settings.openaiApiBase) {
      apiConfig.apiBase = settings.openaiApiBase;
    }
    // Build multimodal user content when images are present
    const userContent: ChatMessage['content'] = hasImages
      ? [
          { type: 'text', text: postText },
          ...imageUrls.map(url => ({ type: 'image_url', image_url: { url } }))
        ]
      : postText;
    const callFn = apiName === 'anthropic' ? callAnthropicAPI : callDirectAPI;
    const rawText = await callFn([
      { role: 'system', content: simpleSystemPrompt },
      { role: 'user', content: userContent }
    ], apiConfig);
    result = rawText.split('\n').map(l => l.replace(/^\d+[.)-]\s*/, '').trim()).filter(l => l && l.length <= 40 && !l.startsWith('<')).slice(0, count);
  }
  return result.map(item => item.toLowerCase());
}

// ==================== Feed check-in suggestions ====================

// The feed check-in card's prompt: the trash-can's ask (what makes the post
// grating, as specifically as possible) from an easily offended reader, each
// line labeled tone or topic so the card can lead with tones. Tones may name
// the subject ("political mockery"); a bare subject is a topic. Mirrors the
// backend's build_checkin_suggest_messages (lambda/tweet_filter.py), which
// the Imbue model gets instead.
const CHECKIN_TONES = 5;
const CHECKIN_TOPICS = 3;
const CHECKIN_SUGGEST_PROMPT = (hasImages: boolean) =>
  `Given a social media post, suggest exactly ${CHECKIN_TONES + CHECKIN_TOPICS} filter phrases (1-3 words each) that someone might add to hide posts like this one. Pick them as an extremely nitpicky, easily offended reader who finds something to object to in every post would: focus on what makes this post grating or unwelcome, and make each phrase as specific to it as possible. The sharpest phrases pair what the post is about with what is wrong with it. Label each phrase as one of two kinds:
- tone: the phrase itself is a put-down. It names something grating about how the post is written or how the poster behaves, and may name the subject too (for example political mockery, partisan bickering, crypto shilling, smug humblebragging, whiny venting).
- topic: a plain subject with no judgment in it (for example politics, crypto, sports betting).
Give ${CHECKIN_TONES} tones and ${CHECKIN_TOPICS} topics. Only use an example if it genuinely fits the post. Each phrase must still work as a category: if another model were asked "does this post relate to [phrase]?", it would say yes.${hasImages ? ' Consider BOTH the text and any attached images.' : ''} Output exactly ${CHECKIN_TONES + CHECKIN_TOPICS} lines and nothing else: the tones first, best fit first, each as "tone: <phrase>", then the topics, each as "topic: <phrase>".`;

export interface CheckinSuggestions { topics: string[]; tones: string[] }

/** Splits "topic: …" / "tone: …" lines. An unlabeled line (an older backend
 *  answering with the trash-can's prompt) counts as a tone. */
function parseCheckinLines(lines: string[]): CheckinSuggestions {
  const out: CheckinSuggestions = { topics: [], tones: [] };
  for (const line of lines) {
    const m = line.match(/^(topic|tone)\s*:\s*(.+)$/i);
    const phrase = (m ? m[2] : line).replace(/[*_`"]/g, '').trim().toLowerCase();
    const list = m?.[1].toLowerCase() === 'topic' ? out.topics : out.tones;
    if (phrase && phrase.length <= 40 && !out.topics.includes(phrase) && !out.tones.includes(phrase)) list.push(phrase);
  }
  return out;
}

/** The candidate lines from the configured model, cleaned of list markers. */
async function generateCheckinLines(postText: string, imageUrls: string[], settings: Settings): Promise<string[]> {
  const clean = (raw: string) => raw.split('\n')
    .map(l => l.replace(/^\d+[.)-]\s*/, '').replace(/^[-*•]\s+/, '').trim())
    .filter(l => l && !l.startsWith('<'));
  const hasImages = imageUrls.length > 0;
  if (process.env.HAS_IMBUE_BACKEND === 'true' && settings.selectedModel === 'imbue') {
    const response = await callImbueAPI({ text: postText, imageUrls }, undefined, 'suggestAnnoying', undefined, { style: 'checkin' });
    return response.suggestions || [];
  }
  if (settings.selectedModel?.startsWith('local:')) {
    // Text only, like the trash-can's local path.
    const modelName = settings.selectedModel.split(':')[1];
    await localEngine.ensureLoaded(modelName);
    return clean(await localEngine.generate([
      { role: 'system', content: CHECKIN_SUGGEST_PROMPT(false) },
      { role: 'user', content: postText },
    ], 150, { priority: 1, temperature: 0.7 }));
  }
  if (settings.selectedModel?.startsWith('iosLocal:')) {
    const modelName = settings.selectedModel.split(':')[1];
    return clean(await iosLocalGenerate(CHECKIN_SUGGEST_PROMPT(false), postText, { maxOutputTokens: 150, modelName }));
  }
  const [apiName, ...nameParts] = settings.selectedModel.split(':');
  const apiConfig: APIConfig = { modelName: nameParts.join(':'), apiName, apiKey: (settings[API_KEY_SETTINGS[apiName]] as string) || null };
  if (apiName === 'openai' && settings.openaiApiBase) apiConfig.apiBase = settings.openaiApiBase;
  const userContent: ChatMessage['content'] = hasImages
    ? [{ type: 'text', text: postText }, ...imageUrls.map(url => ({ type: 'image_url', image_url: { url } }))]
    : postText;
  const callFn = apiName === 'anthropic' ? callAnthropicAPI : callDirectAPI;
  return clean(await callFn([
    { role: 'system', content: CHECKIN_SUGGEST_PROMPT(hasImages) },
    { role: 'user', content: userContent },
  ], apiConfig));
}

/** The phrases among `phrases` that the filter model says match the post:
 *  one batched call where the model supports it, else one call per phrase. */
async function validatePhrases(postText: string, imageUrls: string[], phrases: string[], settings: Settings): Promise<string[]> {
  if (!phrases.length) return [];
  let batched: string[] | null = null;
  if (settings.selectedModel?.startsWith('local:')) batched = await validatePhrasesBatchedLocal(postText, imageUrls, phrases, settings);
  else if (settings.selectedModel?.startsWith('iosLocal:')) batched = await validatePhrasesBatchedIosLocal(postText, imageUrls, phrases, settings);
  else if (process.env.HAS_IMBUE_BACKEND === 'true' && settings.selectedModel === 'imbue') batched = await validatePhrasesBatchedImbue(postText, imageUrls, phrases);
  if (batched) return batched;
  const passes = await Promise.all(phrases.map(phrase =>
    validateFilterPhrase(postText, imageUrls, phrase, settings).catch(() => false)));
  return phrases.filter((_, i) => passes[i]);
}

/** Topic and tone filter phrases for a post, each kind best first, all
 *  validated against the filter model. */
export async function suggestCheckinReasons(postText: string, imageUrls: string[], siteId?: SiteId): Promise<CheckinSuggestions> {
  const settings = await getSettings(siteId);
  const candidates = parseCheckinLines(await generateCheckinLines(postText, imageUrls, settings));
  const valid = new Set(await validatePhrases(postText, imageUrls, [...candidates.topics, ...candidates.tones], settings));
  const result = { topics: candidates.topics.filter(p => valid.has(p)), tones: candidates.tones.filter(p => valid.has(p)) };
  console.log('[Suggest] check-in candidates:', candidates, 'validated:', result);
  return result;
}

// Validate all candidate phrases against the local model in one multi-category
// inference call. Returns the matched phrases (in candidate order), or null
// when the call errored or the verdict row was malformed — callers should fall
// back to per-phrase validation in that case.
async function validatePhrasesBatchedLocal(postText: string, imageUrls: string[], phrases: string[], settings: Settings): Promise<string[] | null> {
  const modelName = settings.selectedModel.split(':')[1];
  const modelConfig = PREDEFINED_MODELS.local?.find(m => m.name === modelName) || {} as LocalModelDef;
  const postData = { text: postText, imageUrls: imageUrls || [] };
  try {
    const localResult = await callLocalInference(postData, phrases, modelConfig, modelName, { priority: 1 });
    const parsed = parseTableYesnoResponse(localResult.rawResponse ?? null, phrases);
    return parsed.malformed ? null : parsed.matches;
  } catch (err) {
    console.warn('[Suggest] batched validation error:', (err as Error).message);
    return null;
  }
}

// Imbue twin of validatePhrasesBatchedLocal: every candidate as a category of
// one validatePhrase request (the backend's verdict row is one yes/no per
// category), instead of a request per phrase against the rate limit.
async function validatePhrasesBatchedImbue(postText: string, imageUrls: string[], phrases: string[]): Promise<string[] | null> {
  const postData = { text: postText, imageUrls: imageUrls || [] };
  try {
    const response = await callImbueAPI(postData, phrases, 'validatePhrase');
    const parsed = parseTableYesnoResponse(response.rawResponse ?? null, phrases);
    return parsed.malformed ? null : parsed.matches;
  } catch (err) {
    console.warn('[Suggest] batched validation error:', (err as Error).message);
    return null;
  }
}

// iOS twin of validatePhrasesBatchedLocal: one multi-category classify over
// the native bridge instead of one prefill per phrase on the phone's serial
// inference queue. Same null-on-malformed contract.
async function validatePhrasesBatchedIosLocal(postText: string, imageUrls: string[], phrases: string[], settings: Settings): Promise<string[] | null> {
  const modelName = settings.selectedModel.split(':')[1];
  const modelConfig = PREDEFINED_MODELS.iosLocal?.find(m => m.name === modelName) ?? null;
  const postData = { text: postText, imageUrls: imageUrls || [] };
  try {
    const result = await iosLocalClassify(postData, phrases, modelConfig);
    const parsed = parseTableYesnoResponse(result.rawResponse ?? null, phrases);
    return parsed.malformed ? null : parsed.matches;
  } catch (err) {
    console.warn('[Suggest] batched iosLocal validation error:', (err as Error).message);
    return null;
  }
}

// Generate 9 candidate filter phrases up front, then return the first 3 that validate
export async function suggestAnnoyingReasons(postText: string, imageUrls: string[], siteId?: SiteId, tabId?: number): Promise<string[]> {
  const settings = await getSettings(siteId);
  const rejected: string[] = [];

  const candidates = await generateCandidatePhrases(postText, imageUrls, 9, rejected, settings);

  const uniqueCandidates = [...new Set(candidates)];
  let validatedCount = 0;

  function sendProgress(): void {
    if (tabId) {
      void sendToTab(tabId, {
        type: 'annoyingProgress',
        verified: validatedCount,
        total: 3
      });
    }
  }

  // Batched fast path for the local models and the Imbue backend: validate
  // every candidate in one multi-category call — a single prefill of the
  // post instead of one per phrase (on the serial WebGPU queue locally; one
  // request instead of nine against the backend's rate limit) — using the
  // same verdict-row format the feed filter runs in production. Falls through to the
  // per-phrase loop below when the row comes back malformed, so one bad row
  // costs a retry instead of the whole click.
  const isLocal = settings.selectedModel?.startsWith('local:');
  const isIosLocal = settings.selectedModel?.startsWith('iosLocal:');
  const isImbue = process.env.HAS_IMBUE_BACKEND === 'true' && settings.selectedModel === 'imbue';
  if ((isLocal || isIosLocal || isImbue) && uniqueCandidates.length > 1) {
    const matches = isLocal
      ? await validatePhrasesBatchedLocal(postText, imageUrls, uniqueCandidates, settings)
      : isIosLocal
        ? await validatePhrasesBatchedIosLocal(postText, imageUrls, uniqueCandidates, settings)
        : await validatePhrasesBatchedImbue(postText, imageUrls, uniqueCandidates);
    if (matches !== null) {
      const finalValidated = matches.slice(0, 3);
      validatedCount = finalValidated.length;
      sendProgress();
      return finalValidated;
    }
    console.warn('[Suggest] batched validation failed; falling back to per-phrase validation');
  }

  const results = await Promise.all(uniqueCandidates.map(async (phrase) => {
    try {
      const passes = await validateFilterPhrase(postText, imageUrls, phrase, settings);
      if (passes && validatedCount < 3) {
        validatedCount++;
        sendProgress();
      }
      return { phrase, passes };
    } catch (err) {
      console.warn(`[Suggest] Validation error for "${phrase}":`, (err as Error).message);
      return { phrase, passes: false };
    }
  }));

  const finalValidated = results.filter(r => r.passes).map(r => r.phrase).slice(0, 3);
  return finalValidated;
}
