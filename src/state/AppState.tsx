import React, { createContext, useContext, useMemo, useState, useCallback } from 'react';
import { AppState as RNAppState } from 'react-native';
import { LanguageCode } from '../data/languages';
import { ApiError, clearTokens, getAccessToken } from '../lib/api/client';
import { unregisterPushNotifications } from '../hooks/usePushNotifications';
import { loginRevenueCat, logoutRevenueCat } from '../lib/revenueCat';
import { getMe } from '../lib/api/auth';
import type { MeResponse } from '../lib/api/types';
import { addBookmark, getBookmarks, removeBookmark } from '../lib/api/bookmarks';
import { invalidateBookmarksCache } from '../hooks/useBookmarks';
import { getReadingHistory, recordReadingHistoryView } from '../lib/api/readingHistory';
import { invalidateReadingHistoryCache } from '../hooks/useReadingHistory';
import { follow as followRequest, getFollows, unfollow as unfollowRequest } from '../lib/api/follows';
import { removeArticleOffline } from '../lib/offlineArticles';
import { conversationStore } from '../lib/sia/conversationStore';
import type { Article } from '../data/types';

export type AccessibilityPrefs = {
  largeTouchTargets: boolean;
  reduceMotion: boolean;
  boldText: boolean;
  screenReaderHints: boolean;
};

export type DataOfflinePrefs = {
  wifiOnly: boolean;
  autoDownloadSaved: boolean;
  preloadImages: boolean;
};

export type ProfileInfo = {
  name: string;
  email: string;
  role: string;
};

export type TaxonomyUsage = Record<string, { count: number; lastUsedAt: number }>;

type AppStateValue = {
  // Real session from AeroPaywall auth (IMPLEMENTATION_PLAN.md §16.3 Step 1/2). `isSubscribed` is
  // derived from `authUser.subscription?.status`, never stored separately — the server is the
  // only source of truth for subscription state, per §17. There is no client-computed
  // free-article counter anymore: per-article gating comes from the real `stage` in
  // ArticleEntitlement.
  authUser: MeResponse | null;
  setAuthUser: (u: MeResponse | null) => void;
  refreshSession: () => Promise<void>;
  logout: () => void;
  isSubscribed: boolean;
  savedArticleIds: string[];
  toggleSaved: (article: Article) => void;
  language: LanguageCode;
  setLanguage: (l: LanguageCode) => void;
  readingHistoryIds: string[];
  recordView: (article: Article) => void;
  clearHistory: () => void;
  watchlistSymbols: string[];
  toggleWatchlist: (symbol: string) => void;
  downloadedArticleIds: string[];
  toggleDownload: (id: string) => void;
  clearDownloads: () => void;
  accessibilityPrefs: AccessibilityPrefs;
  setAccessibilityPref: (key: keyof AccessibilityPrefs, value: boolean) => void;
  dataOfflinePrefs: DataOfflinePrefs;
  setDataOfflinePref: (key: keyof DataOfflinePrefs, value: boolean) => void;
  // Real WP category ids (as strings) — matches follows.ts's FollowRow.termId, not display labels.
  followedTopics: string[];
  toggleFollowedTopic: (categoryId: string, categoryName: string) => void;
  // False until the mount-time session-restore attempt (below) has settled — SplashScreen waits
  // on this before deciding whether a stored session means skip straight to Main.
  sessionRestored: boolean;
  readNotificationIds: string[];
  markNotificationRead: (id: string) => void;
  markAllNotificationsRead: (ids: string[]) => void;
  biometricReEntry: boolean;
  setBiometricReEntry: (v: boolean) => void;
  profile: ProfileInfo;
  setProfile: (p: ProfileInfo) => void;
  taxonomyUsage: TaxonomyUsage;
  recordTaxonomyUse: (name: string) => void;
};

const AppStateContext = createContext<AppStateValue | undefined>(undefined);

const DEFAULT_ACCESSIBILITY_PREFS: AccessibilityPrefs = {
  largeTouchTargets: false,
  reduceMotion: false,
  boldText: false,
  screenReaderHints: true,
};

const DEFAULT_DATA_OFFLINE_PREFS: DataOfflinePrefs = {
  wifiOnly: true,
  autoDownloadSaved: false,
  preloadImages: true,
};

const DEFAULT_PROFILE: ProfileInfo = {
  name: 'Ada Okafor',
  email: 'ada.okafor@example.com',
  role: 'Investor',
};

// Phase 1 prototype: local-only mock state. Every touchpoint here is a stand-in
// for the real Entitlement Service / Saved-articles API — see IMPLEMENTATION_PLAN.md §13 Phase 3.
// `language` similarly stands in for a real i18n/translation pipeline — see LanguageScreen.
export function AppStateProvider({ children }: { children: React.ReactNode }) {
  const [authUser, setAuthUser] = useState<MeResponse | null>(null);
  const [sessionRestored, setSessionRestored] = useState(false);
  const isSubscribed = authUser?.subscription?.status === 'active';
  const [savedArticleIds, setSavedArticleIds] = useState<string[]>([]);
  const [readingHistoryIds, setReadingHistoryIds] = useState<string[]>([]);

  // Bookmarks/reading history are server-backed once signed in — seeded here (not lazily inside
  // ForYouScreen) so isSaved checks on ArticleCard/HeroArticleCard/ArticleReaderScreen are
  // correct app-wide, not just on the Saved tab itself.
  const syncServerBackedLists = useCallback(async () => {
    const [bookmarks, history, follows] = await Promise.all([
      getBookmarks().catch(() => []),
      getReadingHistory().catch(() => []),
      getFollows().catch(() => []),
    ]);
    setSavedArticleIds(bookmarks.map((b) => b.postId));
    setReadingHistoryIds(history.map((h) => h.postId));
    setFollowedTopics(follows.filter((f) => f.taxonomy === 'category').map((f) => f.termId));
  }, []);

  const refreshSession = useCallback(async () => {
    const token = await getAccessToken();
    if (!token) {
      setAuthUser(null);
      setSavedArticleIds([]);
      setReadingHistoryIds([]);
      setFollowedTopics([]);
      return;
    }
    try {
      const user = await getMe();
      setAuthUser(user);
      void syncServerBackedLists();
      // Ties RevenueCat's own identity to this user so a later native purchase's webhook can match
      // back to them (see revenueCat.ts) — safe to call on every refresh, not just a fresh login.
      void loginRevenueCat(user.id);
    } catch (err) {
      // Bug found live: this used to swallow every failure identically, so a genuinely revoked
      // session (password changed elsewhere, staff deactivation) looked exactly like a transient
      // network blip — authUser never cleared, and the UI kept showing the reader as signed in
      // while every subsequent authenticated call quietly failed behind it. client.ts's apiRequest
      // already tries one silent refresh before giving up, so an ApiError(401) reaching here means
      // the refresh token itself was rejected too — a real revocation, not a hiccup. Only that case
      // clears the session; any other failure (offline, 5xx) still leaves the last-known session in
      // place, same as before.
      if (err instanceof ApiError && err.status === 401) {
        setAuthUser(null);
        setSavedArticleIds([]);
        setReadingHistoryIds([]);
        setFollowedTopics([]);
      }
    }
  }, [syncServerBackedLists]);
  const [language, setLanguage] = useState<LanguageCode>('en');
  const [watchlistSymbols, setWatchlistSymbols] = useState<string[]>(['NGX', 'USDNGN']);
  const [downloadedArticleIds, setDownloadedArticleIds] = useState<string[]>([]);
  const [accessibilityPrefs, setAccessibilityPrefs] = useState<AccessibilityPrefs>(DEFAULT_ACCESSIBILITY_PREFS);
  const [dataOfflinePrefs, setDataOfflinePrefs] = useState<DataOfflinePrefs>(DEFAULT_DATA_OFFLINE_PREFS);
  const [followedTopics, setFollowedTopics] = useState<string[]>([]);
  const [readNotificationIds, setReadNotificationIds] = useState<string[]>([]);
  const [biometricReEntry, setBiometricReEntry] = useState(false);
  const [profile, setProfile] = useState<ProfileInfo>(DEFAULT_PROFILE);
  const [taxonomyUsage, setTaxonomyUsage] = useState<TaxonomyUsage>({});

  React.useEffect(() => {
    void refreshSession().finally(() => setSessionRestored(true));
  }, [refreshSession]);

  // A subscription bought on the website (or cancelled/renewed from either side) must show up
  // here without the reader having to force-quit and reopen the app — subscriptionStatus is one
  // shared claim off one shared backend, so "same account, same status, from either platform" is
  // really just "don't let the app's copy of it go stale while merely backgrounded." Re-checks on
  // every foreground, not on an interval, since that's the moment it's actually likely to have
  // changed underneath the app (came back from the browser/App Store/another device).
  React.useEffect(() => {
    const subscription = RNAppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') void refreshSession();
    });
    return () => subscription.remove();
  }, [refreshSession]);

  // profile.name/email must track the real session, not the Phase 1 mock default below —
  // `role` has no server equivalent yet, so it stays local-only.
  React.useEffect(() => {
    if (!authUser) return;
    const name = [authUser.firstName, authUser.lastName].filter(Boolean).join(' ').trim();
    setProfile((prev) => ({ ...prev, name: name || authUser.email, email: authUser.email }));
  }, [authUser]);

  const value = useMemo(
    () => ({
      authUser,
      setAuthUser,
      refreshSession,
      sessionRestored,
      logout: () => {
        setAuthUser(null);
        setProfile(DEFAULT_PROFILE);
        void unregisterPushNotifications();
        void logoutRevenueCat();
        void clearTokens();
        // Sia conversations are private to the reader — don't leave them on a phone that may change hands.
        void conversationStore.clearAll();
      },
      isSubscribed,
      savedArticleIds,
      // Optimistic, same posture as the web SDK's bookmark-button.ts: flips immediately, then
      // fires the real request in the background. A failed request (offline, or a mock/demo
      // article with no real sourceUrl to save) just means this save won't survive a refetch —
      // never blocks or errors the tap itself.
      toggleSaved: (article: Article) => {
        const isSaved = savedArticleIds.includes(article.id);
        setSavedArticleIds((prev) => (isSaved ? prev.filter((x) => x !== article.id) : [...prev, article.id]));
        const request = isSaved
          ? removeBookmark(article.id)
          : addBookmark({ postId: article.id, title: article.headline, url: article.sourceUrl ?? '', imageUrl: article.imageUrl });
        request.then(invalidateBookmarksCache).catch(() => undefined);
      },
      language,
      setLanguage,
      readingHistoryIds,
      // Optimistic local ordering plus a fire-and-forget server write, mirroring the web SDK's
      // recordReadingHistoryView() exactly — never blocks the reading session.
      recordView: (article: Article) => {
        setReadingHistoryIds((prev) => [article.id, ...prev.filter((x) => x !== article.id)].slice(0, 50));
        if (!authUser) return;
        recordReadingHistoryView({
          postId: article.id,
          title: article.headline,
          url: article.sourceUrl ?? '',
          imageUrl: article.imageUrl,
        });
        invalidateReadingHistoryCache();
      },
      // No bulk-clear endpoint exists server-side (reading history self-prunes to 200 rows) —
      // this only clears the local id list and cached hook data, used by the Account & Security
      // screen's simulated "delete account" flow, not a real per-reader data-deletion action.
      clearHistory: () => {
        setReadingHistoryIds([]);
        invalidateReadingHistoryCache();
      },
      watchlistSymbols,
      toggleWatchlist: (symbol: string) =>
        setWatchlistSymbols((prev) => (prev.includes(symbol) ? prev.filter((x) => x !== symbol) : [...prev, symbol])),
      downloadedArticleIds,
      toggleDownload: (id: string) =>
        setDownloadedArticleIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id])),
      clearDownloads: () => {
        const ids = downloadedArticleIds;
        setDownloadedArticleIds([]);
        void Promise.all(ids.map(removeArticleOffline));
      },
      accessibilityPrefs,
      setAccessibilityPref: (key: keyof AccessibilityPrefs, val: boolean) =>
        setAccessibilityPrefs((prev) => ({ ...prev, [key]: val })),
      dataOfflinePrefs,
      setDataOfflinePref: (key: keyof DataOfflinePrefs, val: boolean) =>
        setDataOfflinePrefs((prev) => ({ ...prev, [key]: val })),
      followedTopics,
      // categoryId is the real WP category id (string form) — matches useInterestCategories'
      // InterestChipGrid data and follows.ts's FollowRow.termId. Optimistic, same posture as
      // toggleSaved above.
      toggleFollowedTopic: (categoryId: string, categoryName: string) => {
        const isFollowed = followedTopics.includes(categoryId);
        setFollowedTopics((prev) => (isFollowed ? prev.filter((id) => id !== categoryId) : [...prev, categoryId]));
        const request = isFollowed
          ? unfollowRequest('category', categoryId)
          : followRequest({ taxonomy: 'category', termId: categoryId, termLabel: categoryName });
        request.catch(() => undefined);
      },
      readNotificationIds,
      markNotificationRead: (id: string) =>
        setReadNotificationIds((prev) => (prev.includes(id) ? prev : [...prev, id])),
      markAllNotificationsRead: (ids: string[]) =>
        setReadNotificationIds((prev) => Array.from(new Set([...prev, ...ids]))),
      biometricReEntry,
      setBiometricReEntry,
      profile,
      setProfile,
      taxonomyUsage,
      recordTaxonomyUse: (name: string) =>
        setTaxonomyUsage((prev) => ({
          ...prev,
          [name]: { count: (prev[name]?.count ?? 0) + 1, lastUsedAt: Date.now() },
        })),
    }),
    [
      authUser,
      refreshSession,
      sessionRestored,
      isSubscribed,
      savedArticleIds,
      language,
      readingHistoryIds,
      watchlistSymbols,
      downloadedArticleIds,
      accessibilityPrefs,
      dataOfflinePrefs,
      followedTopics,
      readNotificationIds,
      biometricReEntry,
      profile,
      taxonomyUsage,
    ]
  );

  return <AppStateContext.Provider value={value}>{children}</AppStateContext.Provider>;
}

export function useAppState() {
  const ctx = useContext(AppStateContext);
  if (!ctx) throw new Error('useAppState must be used within AppStateProvider');
  return ctx;
}
