// API provider functions: callDirectAPI, callAnthropicAPI, callImbueAPI, and sendFeedback

import { convertSystemToUserMessages } from '../shared/utils';
import { API_BASE_URLS } from '../shared/models';
import { imbueWebSocket } from './ws-manager';
import type { ChatMessage, APIConfig, DirectAPIResponse, ImbueFilterResponse, ImbueSuggestResponse, ImbueAiTextResponse, ImbueAiImageResponse, ImbueDetectAiIntentResponse, ImbueBlueskySearchResponse, EvaluationPostData } from '../types';
import type { SeenFilter } from '../shared/bluesky';

// Call an OpenAI-compatible API directly from the extension via fetch
// Used for OpenAI, OpenRouter, Requesty, and Gemini models
export async function callDirectAPI(messages: ChatMessage[], apiConfig: APIConfig): Promise<string> {
  const baseUrl = apiConfig.apiBase
    ? apiConfig.apiBase.replace(/\/+$/, '')
    : API_BASE_URLS[apiConfig.apiName];

  if (!baseUrl) {
    throw new Error(`Unknown API: ${apiConfig.apiName}`);
  }

  const endpointUrl = `${baseUrl}/chat/completions`;

  // Build headers
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiConfig.apiKey}`
  };

  // OpenRouter extra headers
  if (apiConfig.apiName === 'openrouter') {
    headers['HTTP-Referer'] = 'https://bouncer.app';
    headers['X-Title'] = 'Bouncer';
  }

  // Requesty extra headers
  if (apiConfig.apiName === 'requesty') {
    headers['HTTP-Referer'] = 'https://bouncer.app';
    headers['X-Title'] = 'Bouncer';
  }

  // Build request body
  const requestBody: Record<string, unknown> = {
    model: apiConfig.modelName,
    messages: messages
  };

  // Merge apiKwargs (e.g., reasoning_effort, temperature)
  if (apiConfig.apiKwargs) {
    Object.assign(requestBody, apiConfig.apiKwargs);
  }

  async function makeRequest(msgs: ChatMessage[]): Promise<DirectAPIResponse> {
    const body = { ...requestBody, messages: msgs };
    console.log(`[Provider:${apiConfig.apiName}] POST ${endpointUrl} model=${apiConfig.modelName} messages=${msgs.length}`);
    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errorBody = await response.text();
      console.log(`[Provider:${apiConfig.apiName}] HTTP ${response.status} error body:`, errorBody);

      // Retry with converted messages if model doesn't support system prompts
      if (errorBody.includes('Developer instruction is not enabled')) {
        console.log(`[Provider:${apiConfig.apiName}] retrying with converted system→user messages`);
        const convertedMessages = convertSystemToUserMessages(msgs);
        const retryResponse = await fetch(endpointUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...requestBody, messages: convertedMessages })
        });
        if (!retryResponse.ok) {
          const retryErrorBody = await retryResponse.text();
          console.log(`[Provider:${apiConfig.apiName}] retry HTTP ${retryResponse.status} error body:`, retryErrorBody);
          throw new Error(`${apiConfig.apiName} API error (HTTP ${retryResponse.status}): ${retryErrorBody}`);
        }
        const retryJson = await retryResponse.text();
        console.log(`[Provider:${apiConfig.apiName}] retry OK body:`, retryJson);
        return JSON.parse(retryJson) as DirectAPIResponse;
      }

      throw new Error(`${apiConfig.apiName} API error (HTTP ${response.status}): ${errorBody}`);
    }

    // Read as text first so we can log the raw body even when it doesn't
    // parse as the expected shape (e.g. OpenRouter's HTTP-200 `{error: ...}`).
    const rawBody = await response.text();
    console.log(`[Provider:${apiConfig.apiName}] HTTP ${response.status} body:`, rawBody);
    return JSON.parse(rawBody) as DirectAPIResponse;
  }

  const responseData = await makeRequest(messages);
  // OpenRouter (and other OpenAI-compatible providers) can return HTTP 200
  // with an `{ error: { message, code } }` body instead of a chat completion
  // — most commonly on rate limit / quota / moderation / upstream-provider
  // failures. Surface the real error instead of letting `.choices[0]` throw
  // a generic TypeError that the pipeline can't classify.
  const choice = responseData.choices?.[0];
  if (!choice?.message?.content) {
    const apiError = (responseData as unknown as { error?: { message?: string; code?: string | number } }).error;
    if (apiError?.message) {
      throw new Error(`${apiConfig.apiName} API error: ${apiError.message}`);
    }
    throw new Error(`${apiConfig.apiName} returned unexpected response shape: ${JSON.stringify(responseData).slice(0, 200)}`);
  }
  console.log(`[Provider:${apiConfig.apiName}] model content:`, choice.message.content);
  return choice.message.content;
}

// Call Anthropic Messages API directly
// Anthropic uses a different format from OpenAI-compatible APIs
export async function callAnthropicAPI(messages: ChatMessage[], apiConfig: APIConfig): Promise<string> {
  const baseUrl = apiConfig.apiBase
    ? apiConfig.apiBase.replace(/\/+$/, '')
    : API_BASE_URLS.anthropic;

  const endpointUrl = `${baseUrl}/messages`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-api-key': apiConfig.apiKey!,
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true'
  };

  // Extract system message and convert user messages to Anthropic format
  let system: string | undefined;
  const anthropicMessages: Array<{ role: string; content: unknown }> = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      system = typeof msg.content === 'string' ? msg.content : (msg.content as Array<{ text?: string }>).map(c => c.text).join('\n');
    } else {
      // Convert OpenAI content format to Anthropic format
      let content: unknown;
      if (typeof msg.content === 'string') {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        content = msg.content.map(part => {
          if (part.type === 'text') {
            return { type: 'text', text: part.text };
          } else if (part.type === 'image_url') {
            const url = part.image_url!.url;
            // Handle base64 data URLs
            const match = url.match(/^data:(image\/[^;]+);base64,(.+)$/);
            if (match) {
              return {
                type: 'image',
                source: { type: 'base64', media_type: match[1], data: match[2] }
              };
            }
            // Handle regular URLs
            return {
              type: 'image',
              source: { type: 'url', url }
            };
          }
          return part;
        });
      } else {
        content = msg.content;
      }
      anthropicMessages.push({ role: msg.role, content });
    }
  }

  const requestBody: Record<string, unknown> = {
    model: apiConfig.modelName,
    max_tokens: 256,
    messages: anthropicMessages
  };

  if (system) {
    requestBody.system = system;
  }

  if (apiConfig.apiKwargs) {
    Object.assign(requestBody, apiConfig.apiKwargs);
  }

  console.log(`[Provider:anthropic] POST ${endpointUrl} model=${apiConfig.modelName} messages=${anthropicMessages.length}`);
  const response = await fetch(endpointUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(requestBody)
  });

  if (!response.ok) {
    const errorBody = await response.text();
    console.error(`[AnthropicAPI] Error body: ${errorBody}`);
    throw new Error(`anthropic API error (HTTP ${response.status}): ${errorBody}`);
  }

  const rawBody = await response.text();
  console.log(`[Provider:anthropic] HTTP ${response.status} body:`, rawBody);
  const responseData = JSON.parse(rawBody) as { content: Array<{ type: string; text: string }> };
  // Anthropic returns content as an array of content blocks
  const textBlocks = responseData.content.filter(b => b.type === 'text');
  const out = textBlocks.map(b => b.text).join('');
  console.log(`[Provider:anthropic] model content:`, out);
  return out;
}

// Call Imbue backend via persistent WebSocket
// tweetData is a single post object: { text, imageUrls, postUrl? }
// aiCategories: the user's phrases that engage the AI detectors instead of
// the classifier (e.g. "AI slop"). Logged server-side only — never classified.
// Auth token is not sent — the WS gateway authenticates the connection itself
// via the App Check token at handshake time.
export async function callImbueAPI(tweetData: EvaluationPostData, categories: string[] | undefined, reason: 'filterPost' | 'validatePhrase', aiCategories?: string[]): Promise<ImbueFilterResponse>;
// style 'checkin': the feed check-in card's labeled topic/tone prompt instead
// of the trash-can's (lambda build_checkin_suggest_messages).
export async function callImbueAPI(tweetData: EvaluationPostData, categories: string[] | undefined, reason: 'suggestAnnoying', aiCategories?: undefined, opts?: { style?: 'checkin' }): Promise<ImbueSuggestResponse>;
export async function callImbueAPI(
  tweetData: EvaluationPostData,
  categories: string[] | undefined,
  reason: string,
  aiCategories?: string[],
  opts?: { style?: 'checkin' },
): Promise<ImbueFilterResponse | ImbueSuggestResponse> {
  const message: Record<string, unknown> = {
    action: "tweetFilter",
    tweetData: tweetData,
    categories: categories || [],
    version: chrome.runtime.getManifest().version,
    reason: reason || 'unknown',
  };
  if (aiCategories && aiCategories.length > 0) {
    message.aiCategories = aiCategories;
  }
  if (opts?.style) message.style = opts.style;

  console.log('[Filter] → request:', message);
  const startedAt = Date.now();

  try {
    const response = await imbueWebSocket.send(message) as unknown as ImbueFilterResponse | ImbueSuggestResponse;
    const wallMs = Date.now() - startedAt;
    console.log(`[Filter] ← response (wallMs=${wallMs}):`, response);
    return response;
  } catch (err) {
    const wallMs = Date.now() - startedAt;
    console.warn(`[Filter] ✗ error after ${wallMs}ms:`, err);
    throw err;
  }
}

// Ask the Imbue backend which of the user's filter phrases indicate an
// intent to remove AI-generated content, via the dedicated detectAiIntent
// route on the same WebSocket gateway. Sent when the phrase LIST changes,
// never per post — the route is rate-limited to 60 requests/min per user.
// Server-side constraints: `phrases` must be a non-empty list of strings
// totalling ≤ 1000 chars (callers enforce this; violations come back as a
// 400 route response).
//
// The 30s timeout doubles as the "no answer" signal: on some backend errors
// the route returns its normal-looking ack but never sends a jobComplete
// (SILENT_ERRORS), so a missing result is expected. Callers treat the
// timeout — like a jobFailed or a null aiFilterPhrases — as an unknown
// verdict, never as an error to surface.
export async function callImbueDetectAiIntent(
  phrases: string[],
): Promise<ImbueDetectAiIntentResponse> {
  const message: Record<string, unknown> = {
    action: 'detectAiIntent',
    phrases,
    version: chrome.runtime.getManifest().version,
  };

  console.log('[AiIntentDetect] → request:', message);
  const startedAt = Date.now();

  try {
    const response = await imbueWebSocket.send(message, { timeout: 30000 }) as unknown as ImbueDetectAiIntentResponse;
    const wallMs = Date.now() - startedAt;
    console.log(`[AiIntentDetect] ← response (wallMs=${wallMs}):`, response);
    return response;
  } catch (err) {
    const wallMs = Date.now() - startedAt;
    console.warn(`[AiIntentDetect] ✗ error after ${wallMs}ms:`, err);
    throw err;
  }
}

// "See more <topic>": one page of Bluesky posts about `topic` from the
// backend's semantic index (EmbeddingGemma 2 over the Jetstream firehose,
// then the filter model as a relevance check), via the blueskySearch route.
// Each search returns the best posts not in `seen`; the worker judges
// candidates in batches until `want` pass (capped at ~5 s), and the route is
// rate-limited to 60 requests/min per user.
// The topics the backend suggests under "See more" (seeMoreSuggestions
// route, which answers directly).
export async function callImbueSeeMoreSuggestions(): Promise<string[]> {
  const reply = await imbueWebSocket.sendAndAwaitReply({
    action: 'seeMoreSuggestions',
    version: chrome.runtime.getManifest().version,
  });
  const topics = Array.isArray(reply.topics) ? reply.topics.filter((t): t is string => typeof t === 'string') : [];
  console.log('[SeeMoreSuggestions] ←', reply.source, topics);
  return topics;
}

// The "See more" card's personal picks (seeMorePicks route): the search
// worker has the filter model write candidate topics from the taste digest
// and keeps those whose first search fills from `sources`, each with the
// interest it serves. Takes a few seconds (every candidate's supply is
// checked).
export async function callImbueSeeMorePicks(
  digest: string,
  sources: Array<'bluesky' | 'x'>,
): Promise<Array<{ interest: string; topic: string }>> {
  const response = await imbueWebSocket.send({
    action: 'seeMorePicks',
    digest,
    sources,
    version: chrome.runtime.getManifest().version,
  }, { timeout: 60000 }) as unknown as { picks?: unknown };
  if (!Array.isArray(response?.picks)) throw new Error('seeMorePicks returned no picks');
  return response.picks.filter((p): p is { interest: string; topic: string } =>
    typeof p?.interest === 'string' && typeof p?.topic === 'string');
}

export async function callImbueBlueskySearch(
  topic: string,
  sources: Array<'bluesky' | 'x'>,
  seen: SeenFilter | null,
  want: number,
): Promise<ImbueBlueskySearchResponse> {
  const message: Record<string, unknown> = {
    action: 'blueskySearch',
    topic,
    sources,
    // Posts already seen or fetched, for the backend to skip
    // (buildSeenFilter). There is no cursor: each search returns the best
    // posts not in here.
    seen,
    // How many matching posts to find before replying; the worker checks
    // candidates in batches until it has them (or hits its cap).
    want,
    version: chrome.runtime.getManifest().version,
  };

  console.log('[BlueskySearch] → request:', { ...message, seen: seen && `${seen.m} bits` });
  const startedAt = Date.now();

  try {
    const response = await imbueWebSocket.send(message, { timeout: 45000 }) as unknown as ImbueBlueskySearchResponse;
    const wallMs = Date.now() - startedAt;
    console.log(`[BlueskySearch] ← response (wallMs=${wallMs}):`, response);
    return response;
  } catch (err) {
    const wallMs = Date.now() - startedAt;
    console.warn(`[BlueskySearch] ✗ error after ${wallMs}ms:`, err);
    throw err;
  }
}

// Call the Imbue AI-text-detection worker via the same WebSocket gateway.
// Routes to a dedicated worker via the `detectAiText` action; threshold is applied client-side.
export async function callImbueAiTextDetection(
  tweetData: EvaluationPostData,
): Promise<ImbueAiTextResponse> {
  const message: Record<string, unknown> = {
    action: 'detectAiText',
    tweetData,
    version: chrome.runtime.getManifest().version,
  };

  console.log('[AiDetect] → request:', message);
  const startedAt = Date.now();

  try {
    const response = await imbueWebSocket.send(message) as unknown as ImbueAiTextResponse;
    const wallMs = Date.now() - startedAt;
    console.log(`[AiDetect] ← response (wallMs=${wallMs}):`, response);
    return response;
  } catch (err) {
    const wallMs = Date.now() - startedAt;
    console.warn(`[AiDetect] ✗ error after ${wallMs}ms:`, err);
    throw err;
  }
}

// Call the Imbue AI-image-detection worker via the same WebSocket gateway.
// Routes to a dedicated worker via the `detectAiImage` action; threshold is
// applied client-side against confidence = max(scores).
export async function callImbueAiImageDetection(
  imageUrls: string[],
): Promise<ImbueAiImageResponse> {
  const message: Record<string, unknown> = {
    action: 'detectAiImage',
    tweetData: { imageUrls },
    version: chrome.runtime.getManifest().version,
  };

  console.log('[AiImageDetect] → request:', message);
  const startedAt = Date.now();

  try {
    const response = await imbueWebSocket.send(message) as unknown as ImbueAiImageResponse;
    const wallMs = Date.now() - startedAt;
    console.log(`[AiImageDetect] ← response (wallMs=${wallMs}):`, response);
    return response;
  } catch (err) {
    const wallMs = Date.now() - startedAt;
    console.warn(`[AiImageDetect] ✗ error after ${wallMs}ms:`, err);
    throw err;
  }
}

interface FeedbackMessage {
  action: string;
  tweetData: EvaluationPostData;
  categories: string[];
  version: string;
  model: string;
  rawResponse: string;
  reasoning: string;
  decision: string;
  authToken?: string;
}

// Send feedback (false_positive / false_negative) to Imbue via persistent WebSocket
export async function sendFeedback(feedbackMessage: FeedbackMessage, authToken?: string | null): Promise<void> {
  if (authToken) {
    feedbackMessage.authToken = authToken;
  }
  try {
    await imbueWebSocket.sendFireAndForget(feedbackMessage);
  } catch (err) {
    console.error('[Bouncer] Feedback send error:', err);
  }
}
