package com.imbue.bouncer.state

import com.imbue.bouncer.push.PushSite

data class BouncerUiState(
    // Which platform's tab is displayed. This — not a parse of currentUrl —
    // drives the NavBar's platform label: currentUrl can legitimately be a
    // URL that maps to no platform (Google auth) or momentarily to the wrong
    // one, and parsing it with a Twitter fallback left the label stuck on X.
    val activePlatformId: String = "twitter",
    val phrases: List<String> = emptyList(),
    val filteredCount: Int = 0,
    val themeMode: String = "dark",
    val canGoBack: Boolean = false,
    val canGoForward: Boolean = false,
    val currentUrl: String = "",
    val isSheetPresented: Boolean = false,
    // The sheet opens on its See more list (a tap on a See more post's
    // "From …" line) rather than Filter out.
    val sheetOpensOnSeeMore: Boolean = false,
    val isFilteredModalOpen: Boolean = false,
    // AI detection (text + images, one signal) has no manual on/off switch —
    // it is driven entirely by the user's natural-language filter phrases
    // (see the extension's background/ai-intent.ts). `aiDetectionOn` mirrors
    // that derived state; `aiDetectionPending` dims the sheet's sparkle
    // indicator while the backend round trip that follows a tap is in
    // flight — the counterpart of the desktop indicator's `.pending` class
    // and the iOS sheet's `aiDetectionPending`.
    val aiDetectionOn: Boolean = false,
    val aiDetectionPending: Boolean = false,
    // First-run badge: until AI detection turns on for the first time, the
    // sheet's sparkle wears a "REMOVE AI SLOP?" pill — the counterpart of the
    // desktop indicator's `with-badge` pill (content.css). Mirrors the
    // extension's persisted `aiIndicatorBadgeDismissed` flag (written on
    // first activation; see refreshAiIndicatorUI in content/ui.ts). Defaults
    // to true so existing users never see a flash of the badge before the
    // first state load.
    val aiBadgeDismissed: Boolean = true,
    val filterReplies: Boolean = true,
    // Settings-sheet "Debug mode" toggle: enables the press-and-hold reasoning
    // popup on posts. The sole switch for it on Android, debug and release
    // alike (see addContextMenuHandler in content/ui.ts). Defaults off.
    val debugModeEnabled: Boolean = false,
    // The active platform's excluded accounts (display form, e.g. "@handle"),
    // mirrored from the extension's `excludedAccounts_<siteId>` storage via
    // __ff_loadExcludedAccounts. Posts from these accounts are never
    // classified or hidden. Edited from the settings sheet; also grows when
    // the user taps "Never filter @x" in the filtered-posts modal.
    val excludedAccounts: List<String> = emptyList(),
    // "See more" topics (X only): posts about them are mixed into the X
    // timeline (content/bluesky-see-more.ts). Mirrored from the extension's
    // `seeMoreTopics_twitter` storage via __ff_loadSeeMoreTopics; edited from
    // the sheet's See more list. One list, not per platform.
    val seeMoreTopics: List<String> = emptyList(),
    // Where See more's posts come from: "both", "x" or "bluesky" — the
    // extension's `seeMoreSource_twitter`, default applied by the extension
    // (__ff_getSeeMoreSource). "both" only shows until the first load.
    val seeMoreSource: String = "both",
    // Whether See more may show NSFW posts: the extension's
    // `seeMoreShowNsfw_twitter` (absent = off), the desktop popup's
    // "Show NSFW posts" toggle.
    val seeMoreShowNsfw: Boolean = false,
    // A just-added See more topic whose search turned up NSFW posts while
    // they're off (showNsfwPrompt in content/ui.ts): BouncerApp asks whether
    // to allow them. Null when there's nothing to ask.
    val nsfwPromptTopic: String? = null,
    val hasCompletedOnboarding: Boolean = false,
    val hasLoggedIn: Boolean = false,
    // Set once we actually observe the /home timeline this session — the
    // authoritative "logged in and browsing" signal. Unlike the persisted
    // hasLoggedIn (which Auto Backup can restore stale), this can't be true on
    // the login screen, so UI gated on it (the bouncer tooltip) won't misfire.
    val reachedTimeline: Boolean = false,
    val hasSeenBouncerTooltip: Boolean = false,
    val popupActive: Boolean = false,
    val navBarVisible: Boolean = true,
    // True while an auto-enable attempt is running (off-screen render → click →
    // subscribe). Drives KEEP_SCREEN_ON so the phone doesn't sleep mid-render
    // (the off-screen render is throttled and takes ~30s), and gates the settings
    // "Turn on notifications" button.
    val pushEnableInProgress: Boolean = false,
    // Each push site's settings toggle (display on/off; see
    // BouncerViewModel.setNotificationsEnabled). Missing = off.
    val notificationsEnabled: Map<PushSite, Boolean> = emptyMap(),
    // A top-level document load failed (e.g. no network at launch). GeckoView
    // renders NOTHING on a failed load — without this flag the user would sit
    // on a blank white view that reads as a frozen app. Drives the native
    // offline/error overlay in BouncerApp; cleared by retry or the next
    // successful page load.
    val loadFailed: Boolean = false,
)
