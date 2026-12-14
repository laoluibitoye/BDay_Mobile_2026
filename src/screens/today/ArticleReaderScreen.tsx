import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  Alert,
  NativeScrollEvent,
  NativeSyntheticEvent,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { Feather, Ionicons } from '@expo/vector-icons';
import YoutubePlayer from 'react-native-youtube-iframe';
import type { RootStackParamList } from '../../navigation/types';
import { LinearGradient } from 'expo-linear-gradient';
import { Screen } from '../../components/Screen';
import { AppHeader } from '../../components/AppHeader';
import { ArticleImage } from '../../components/ArticleImage';
import { Button } from '../../components/Button';
import { ReaderControls } from '../../components/ReaderControls';
import { SiaPanel } from '../../components/SiaPanel';
import { AdSlot } from '../../components/AdSlot';
import { FeedEmptyState } from '../../components/FeedEmptyState';
import { LANGUAGES } from '../../data/languages';
import type { Article } from '../../data/types';
import { useAppState } from '../../state/AppState';
import { useAppConfig } from '../../hooks/useAppConfig';
import { useIsSpeaking } from '../../hooks/useIsSpeaking';
import { getArticleEntitlement } from '../../lib/api/entitlement';
import { getRegisteredArticle, getRelatedArticles } from '../../lib/api/content';
import { ArticleCard } from '../../components/ArticleCard';
import { createGiftLink, giftUrl } from '../../lib/api/gift';
import { getComments, postComment, deleteComment, type CommentView } from '../../lib/api/comments';
import { ApiError } from '../../lib/api/client';
import type { ArticleEntitlement, EntitlementStage } from '../../lib/api/types';
import { htmlToParagraphs, lockedPreviewText, LOCKED_PREVIEW_LINES } from '../../lib/htmlToText';
import { toggleSpeak } from '../../lib/tts';
import { recordFinishedArticleAndMaybePrompt } from '../../lib/appRating';
import { getOfflineArticle, removeArticleOffline, saveArticleOffline } from '../../lib/offlineArticles';
import { fontFamily, layout, radius, space, type, useTheme } from '../../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'ArticleReader'>;

// 'transparent' in React Native is transparent BLACK (rgba(0,0,0,0)), not "transparent version of
// whatever's behind it" — a gradient from 'transparent' to an opaque light theme.bg interpolates
// the black-at-alpha-0 start toward the light end color, producing a visible grey/black smudge
// partway through instead of a clean fade. Fading from a transparent version of the SAME color
// avoids that entirely.
function transparentVariant(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, 0)`;
}

// Every article shown here was registered by a real feed fetch before the reader navigated to it
// (Home/SectionFeed/Search/etc. all call registerArticles()/registerArticle() on real results) —
// an unregistered id means a stale/broken deep link, not a legitimate article to fabricate a
// stand-in for.
export function ArticleReaderScreen({ route, navigation }: Props) {
  const article = getRegisteredArticle(route.params.articleId);
  if (!article) {
    return (
      <Screen>
        <AppHeader variant="compact" showBack />
        <FeedEmptyState title="Article not found" message="This article may have been removed or the link is out of date." />
      </Screen>
    );
  }
  return (
    <ArticleReaderView
      article={article}
      navigation={navigation}
      scrollToComments={route.params.scrollToComments}
      giftToken={route.params.giftToken}
    />
  );
}

function ArticleReaderView({
  article,
  navigation,
  scrollToComments,
  giftToken,
}: {
  article: Article;
  navigation: Props['navigation'];
  scrollToComments?: boolean;
  giftToken?: string;
}) {
  const { theme } = useTheme();
  const { width: windowWidth } = useWindowDimensions();
  // The video/image block sits inside the `padding: space.lg` content column below, so its
  // available width is the window width minus that padding on both sides — react-native-youtube-
  // iframe needs a concrete numeric height (unlike a plain aspectRatio style), computed from that.
  const videoWidth = windowWidth - space.lg * 2;
  const videoHeight = (videoWidth * 9) / 16;
  const [fontScale, setFontScale] = useState(0);
  const [isTranslated, setIsTranslated] = useState(false);
  const scrollRef = useRef<ScrollView>(null);
  const {
    authUser,
    isSubscribed,
    savedArticleIds,
    toggleSaved,
    language,
    recordView,
    downloadedArticleIds,
    toggleDownload,
  } = useAppState();
  const appConfig = useAppConfig();
  const languageLabel = LANGUAGES.find((l) => l.code === language)?.label ?? language;
  const isSaved = savedArticleIds.includes(article.id);
  const isDownloaded = downloadedArticleIds.includes(article.id);

  const [comments, setComments] = useState<CommentView[]>([]);
  const [commentsLoading, setCommentsLoading] = useState(true);
  const [nextCommentsCursor, setNextCommentsCursor] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [replyingTo, setReplyingTo] = useState<{ id: string; authorName: string } | null>(null);
  const [postingComment, setPostingComment] = useState(false);
  // Session-only "did I post this" tracking — the server never exposes a userId/ownership
  // marker on a comment (CommentView.author is display-name-only), so this mirrors the web SDK's
  // comments.ts `mineIds` Set exactly: only a comment posted this session shows a delete button.
  const mineIds = useRef<Set<string>>(new Set());
  const [entitlement, setEntitlement] = useState<ArticleEntitlement | null>(null);
  const [readProgress, setReadProgress] = useState(0);
  const [gifting, setGifting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  // Populated only when the live entitlement fetch fails (no connection) and this article was
  // previously downloaded — the offline copy is otherwise never consulted, since the live
  // endpoint is always the freshest, authoritative source when it's reachable.
  const [offlineParagraphs, setOfflineParagraphs] = useState<string[] | null>(null);
  // Bug found live: a failed entitlement fetch with no offline copy rendered the headline/dek/
  // image with a completely blank body and no indication why — reads as "this article is
  // broken," not "the network blipped." This drives a real FeedEmptyState/retry instead.
  const [entitlementFailed, setEntitlementFailed] = useState(false);
  // Mirrors the website's two related-content blocks (single-default.php) — "Related News"
  // (byTag) and "You Might Also Like" (byCategory). Fetched once per article, independent of
  // entitlement/lock state (the website's own gating rule for byTag is applied at render time
  // below, from `isLocked`, not by refetching).
  const [related, setRelated] = useState<{ byTag: Article[]; byCategory: Article[] }>({ byTag: [], byCategory: [] });
  const isSpeaking = useIsSpeaking(article.id);

  const loadEntitlement = useCallback(() => {
    // React Navigation reuses this same screen instance (no remount) for a navigate() into
    // ArticleReader while it's already the focused screen — a push notification, deep link, or
    // the mini-player tapping through to a different article, for instance. Without resetting
    // these here, the previous article's entitlement/offline content kept rendering (full body,
    // unlocked) under the new article's headline for as long as this fetch was in flight — a
    // real, reproducible leak of one article's premium content while viewing another. `stage`'s
    // own fallback (below) already treats a null entitlement as locked for a premium article, so
    // resetting to null here shows a correct loading/locked state instead, never stale content.
    setEntitlement(null);
    setOfflineParagraphs(null);
    setEntitlementFailed(false);
    // giftToken (from a `?aero_gift=` deep link — see useDeepLinking.ts) unlocks this one
    // article for whoever holds the link, same as opening it in a browser.
    getArticleEntitlement(article.id, giftToken)
      .then(setEntitlement)
      .catch(() => {
        setEntitlement(null);
        setEntitlementFailed(true);
        getOfflineArticle(article.id).then((cached) => setOfflineParagraphs(cached?.paragraphs ?? null));
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [article.id, giftToken]);

  useEffect(() => {
    recordView(article);
    loadEntitlement();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [article.id]);

  useEffect(() => {
    setRelated({ byTag: [], byCategory: [] });
    getRelatedArticles(article.id).then(setRelated);
  }, [article.id]);

  useEffect(() => {
    setCommentsLoading(true);
    mineIds.current = new Set();
    getComments(article.id)
      .then((page) => {
        setComments(page.comments);
        setNextCommentsCursor(page.nextCursor);
      })
      .catch(() => {
        setComments([]);
        setNextCommentsCursor(null);
      })
      .finally(() => setCommentsLoading(false));
  }, [article.id]);

  const totalCommentCount = comments.reduce((sum, c) => sum + 1 + c.replies.length, 0);

  const loadMoreComments = useCallback(() => {
    if (!nextCommentsCursor) return;
    getComments(article.id, nextCommentsCursor)
      .then((page) => {
        setComments((prev) => [...prev, ...page.comments]);
        setNextCommentsCursor(page.nextCursor);
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [article.id, nextCommentsCursor]);

  const submitComment = async () => {
    const body = commentDraft.trim();
    if (!body || postingComment) return;
    setPostingComment(true);
    const parentId = replyingTo?.id;
    try {
      const created = await postComment({ postId: article.id, body, parentId });
      mineIds.current.add(created.id);
      setComments((prev) =>
        parentId
          ? prev.map((c) => (c.id === parentId ? { ...c, replies: [...c.replies, created] } : c))
          : [created, ...prev]
      );
      setCommentDraft('');
      setReplyingTo(null);
    } catch (e) {
      Alert.alert(
        'Could not post comment',
        e instanceof ApiError && e.status === 401 ? 'Log in to comment.' : 'Something went wrong. Try again.'
      );
    } finally {
      setPostingComment(false);
    }
  };

  const removeComment = async (id: string, parentId: string | null) => {
    try {
      await deleteComment(id);
      setComments((prev) =>
        parentId
          ? prev.map((c) => (c.id === parentId ? { ...c, replies: c.replies.filter((r) => r.id !== id) } : c))
          : prev.filter((c) => c.id !== id)
      );
    } catch {
      Alert.alert('Could not remove comment', 'Something went wrong. Try again.');
    }
  };

  const stage: EntitlementStage = entitlement?.stage ?? (article.isPremium && !isSubscribed ? 'paid_lock' : 'open');
  const isLocked = stage !== 'open';

  // A reader who scrolled to the end of an unlocked article is at a good moment to (rarely) ask
  // for a store rating — see appRating.ts. Once per opened article.
  const countedFinishedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isLocked && readProgress >= 0.9 && countedFinishedRef.current !== article.id) {
      countedFinishedRef.current = article.id;
      recordFinishedArticleAndMaybePrompt();
    }
  }, [isLocked, readProgress, article.id]);

  // Offline fallback only ever applies to the unlocked, full-content case — a downloaded article
  // was only ever cached while genuinely open (see toggleDownloaded below), so there's nothing to
  // fall back to for a locked one, and no reason to: the paywall/register/profile prompt itself
  // needs no network to render.
  const visibleParagraphs =
    !entitlement && !isLocked && offlineParagraphs
      ? offlineParagraphs
      : htmlToParagraphs((isLocked ? entitlement?.preview : entitlement?.content) ?? '');

  const readingLineHeight = type.bodyReading.lineHeight + fontScale * 1.6;
  const readingTextStyle = [
    type.bodyReading,
    { color: theme.ink, fontSize: type.bodyReading.fontSize + fontScale, lineHeight: readingLineHeight },
  ];

  // Save/listen/download are account-backed — see ArticleCard.tsx's requireAuth for why a guest
  // gets routed to sign in instead of the action running.
  const requireAuth = (action: () => void) => {
    if (authUser) action();
    else navigation.navigate('Auth', { mode: 'login' });
  };

  const toggleDownloaded = async () => {
    if (isDownloaded) {
      await removeArticleOffline(article.id);
      toggleDownload(article.id);
      return;
    }
    if (isLocked || visibleParagraphs.length === 0) return;
    setDownloading(true);
    try {
      await saveArticleOffline(article, visibleParagraphs);
      toggleDownload(article.id);
    } finally {
      setDownloading(false);
    }
  };

  const jumpToComments = () => scrollRef.current?.scrollToEnd({ animated: true });

  // Bug found live: the "Comments" toolbar icon on ArticleCard/HeroArticleCard (every feed, plus
  // the Today hero slot) had no onPress at all, so the tap fell through to the card's own
  // onPress and just opened the article like any other tap — never actually reaching the
  // comments section. Those now navigate here with scrollToComments: true instead. Waits for
  // comments to finish loading (not just article mount) since scrollToEnd before the comments
  // section has rendered its real height would undershoot.
  useEffect(() => {
    if (scrollToComments && !commentsLoading) jumpToComments();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToComments, commentsLoading]);

  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const scrollable = contentSize.height - layoutMeasurement.height;
    setReadProgress(scrollable > 0 ? Math.min(1, Math.max(0, contentOffset.y / scrollable)) : 0);
  };

  const listen = () =>
    requireAuth(() => {
      // A locked article is read aloud only as far as it's shown — see lockedPreviewText.
      const body = isLocked ? lockedPreviewText(visibleParagraphs) : visibleParagraphs.join(' ');
      const text = `${article.headline}. ${body}`;
      toggleSpeak(article.id, text, article.headline, language);
    });

  const shareArticle = () => {
    Share.share({
      message: article.sourceUrl ? `${article.headline}\n\n${article.sourceUrl}` : `${article.headline}\n\n${article.dek}`,
    });
  };

  const giftArticle = async () => {
    if (!article.sourceUrl) {
      Alert.alert('Gift this article', "Gifting isn't available for this article yet.");
      return;
    }
    setGifting(true);
    try {
      const link = await createGiftLink(article.id);
      await Share.share({
        message: `I thought you'd like this — read it free, on me: ${giftUrl(article.sourceUrl, link.token)}`,
      });
    } catch (e) {
      Alert.alert(
        'Could not create gift link',
        e instanceof ApiError && e.status === 401 ? 'Log in to gift an article.' : 'Something went wrong. Try again.'
      );
    } finally {
      setGifting(false);
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <Screen
        scrollRef={scrollRef}
        onScroll={onScroll}
        header={
          // Stays fixed above the scroll (Screen's `header` prop renders outside the
          // ScrollView), so progress stays visible the whole time reading — unlike everything
          // else on this screen, which intentionally scrolls away for more reading room.
          <View style={[styles.progressTrack, { backgroundColor: theme.rule }]}>
            <View style={[styles.progressFill, { backgroundColor: theme.accent, width: `${readProgress * 100}%` }]} />
          </View>
        }
      >
        <AppHeader variant="compact" showBack />
        <View style={styles.actionRow}>
          <Pressable
            hitSlop={8}
            accessibilityLabel={isSpeaking ? 'Stop listening' : 'Listen to this article'}
            onPress={listen}
          >
            <Feather name={isSpeaking ? 'pause-circle' : 'headphones'} size={20} color={isSpeaking ? theme.accent : theme.inkMuted} />
          </Pressable>
          <Pressable
            hitSlop={8}
            accessibilityLabel={`${totalCommentCount} comments, jump to comments`}
            onPress={jumpToComments}
            style={styles.commentAction}
          >
            <Feather name="message-circle" size={20} color={theme.inkMuted} />
            {totalCommentCount > 0 && (
              <Text style={[type.caption, { color: theme.inkMuted, marginLeft: 4 }]}>{totalCommentCount}</Text>
            )}
          </Pressable>
          <Pressable
            onPress={() => requireAuth(() => toggleSaved(article))}
            hitSlop={8}
            accessibilityLabel={isSaved ? 'Remove from saved' : 'Save article'}
          >
            <Ionicons name={isSaved ? 'bookmark' : 'bookmark-outline'} size={20} color={isSaved ? theme.accent : theme.inkMuted} />
          </Pressable>
          <Pressable hitSlop={8} accessibilityLabel="Share article" onPress={shareArticle}>
            <Feather name="share" size={20} color={theme.inkMuted} />
          </Pressable>
          <Pressable hitSlop={8} accessibilityLabel="Gift this article" onPress={giftArticle} disabled={gifting}>
            <Feather name="gift" size={20} color={gifting ? theme.inkFaint : theme.inkMuted} />
          </Pressable>
          <Pressable
            hitSlop={8}
            accessibilityLabel={isDownloaded ? 'Remove downloaded copy' : 'Download for offline'}
            onPress={() => requireAuth(toggleDownloaded)}
            disabled={downloading || (!isDownloaded && (isLocked || visibleParagraphs.length === 0))}
          >
            <Feather
              name={isDownloaded ? 'check-circle' : 'download'}
              size={20}
              color={isDownloaded ? theme.accent : downloading ? theme.inkFaint : theme.inkMuted}
            />
          </Pressable>
          {/* Translate toolbar button removed — language/translation is deprecated for now (see
              LanguageScreen/isTranslated, left in place but unreachable from here). */}
        </View>

        <View style={{ padding: space.lg }}>
          {isTranslated && (
            <View style={[styles.translateBanner, { backgroundColor: theme.accentTint, borderColor: theme.accent }]}>
              <Feather name="globe" size={14} color={theme.accentDeep} />
              <Text style={[type.caption, { color: theme.accentDeep, marginLeft: space.xs, flex: 1 }]}>
                Machine-translated preview · {languageLabel}. Full-article translation is coming in a later release.
              </Text>
            </View>
          )}
          <Text style={[type.mono, { color: theme.inkFaint, marginTop: space.sm }]}>
            {article.section.toUpperCase()}
          </Text>
          <Text style={[type.displayHeadline, { color: theme.ink, marginTop: space.xs }]}>{article.headline}</Text>
          <Text style={[type.bodyUI, { color: theme.inkMuted, marginTop: space.md }]}>{article.dek}</Text>
          <Pressable
            onPress={() => navigation.navigate('ColumnistPage', { authorId: article.authorId })}
            accessibilityRole="button"
            accessibilityLabel={`View ${article.authorName}'s columnist page`}
            hitSlop={8}
          >
            <Text style={[type.mono, { color: theme.inkFaint, marginTop: space.md }]}>
              BY <Text style={{ color: theme.accentDeep }}>{article.authorName.toUpperCase()}</Text> · {article.publishedAt} ·{' '}
              {article.readTime}
            </Text>
          </Pressable>

          {/* Web parity: sdk/src/init.ts's "N free articles left" widget — shown on every article,
              whether this specific one happened to be open (still within the free allowance) or
              locked, counting down to whichever wall is next. A signed-out reader's countdown to
              registering applies to free and premium articles alike, since registration is asked
              for on both — this used to be premium-only, so a reader browsing free articles (the
              overwhelming majority) never saw it even as free views counted toward the same
              limit. A signed-in reader's countdown to the paywall only shows on a premium
              article: the paywall belongs to premium content, so it isn't ahead of them on a
              free one, and warning someone who is happily reading free articles that a subscribe
              wall is coming would only push them away. A subscriber never gets a count back from
              the entitlement endpoint (both fields come back null), so this naturally never
              renders for one. */}
          {(() => {
            const count = authUser ? (article.isPremium ? entitlement?.remaining : null) : entitlement?.remainingToRegister;
            if (count === null || count === undefined) return null;
            const noun = count === 1 ? 'article' : 'articles';
            const wall = authUser ? 'subscribe' : 'register';
            return (
              <View style={[styles.funnelCounter, { backgroundColor: theme.accentTint }]}>
                <Text style={[type.caption, { color: theme.accentDeep }]}>
                  <Text style={{ fontFamily: fontFamily.uiBold }}>{count}</Text> free {noun} left before you need to {wall}
                </Text>
              </View>
            );
          })()}

          {article.featuredVideoId ? (
            // Website parity (single-default.php): a plain, standard embed the reader presses
            // play on themselves — normal controls, no forced autoplay/mute. That's a
            // deliberately different treatment from the muted-autoplay facade used for feed
            // CARDS (ArticleImage.tsx's YouTube-thumbnail fallback), which is passive scroll
            // content, not something a reader has already chosen to open.
            //
            // Bug found live: this used to be a bare WebView pointed straight at
            // youtube.com/embed/{id} with no YouTube IFrame Player API bridge at all — the exact
            // kind of unauthenticated, origin-less embed YouTube's "Error 153" rejects for
            // videos with any embedding restriction. react-native-youtube-iframe drives the real
            // IFrame Player API (the same API script.js's card facade uses) inside its own
            // WebView, which is both the properly-supported embedding method and materially more
            // likely to actually play.
            //
            // useLocalHTML + baseUrlOverride: confirmed live that this library's own default
            // (fetching its player harness page from an external GitHub Pages URL) reliably
            // failed to actually start playback, and that loading the harness as fully local
            // HTML with no baseUrlOverride reproduces Error 153 itself (YouTube's player
            // rejecting an embed with no legitimate origin — a data:/local-HTML load has none).
            // Loading the HTML locally (no network dependency) while telling the webview to
            // treat it as if it came from this site's own real domain gets both: instant load
            // and a legitimate origin YouTube accepts.
            <View style={[styles.featuredImage, { height: videoHeight }]}>
              <YoutubePlayer
                height={videoHeight}
                width={videoWidth}
                videoId={article.featuredVideoId}
                play={false}
                useLocalHTML
                baseUrlOverride={process.env.EXPO_PUBLIC_WP_BASE_URL}
              />
            </View>
          ) : (
            <ArticleImage article={article} style={styles.featuredImage} />
          )}

          <ReaderControls fontScale={fontScale} onFontScaleChange={setFontScale} />

          {entitlementFailed && visibleParagraphs.length === 0 ? (
            <View style={{ marginTop: space.xl }}>
              <FeedEmptyState
                title="Couldn't load this article"
                message="Check your connection and try again."
                onRetry={loadEntitlement}
              />
            </View>
          ) : (
            <View style={{ marginTop: space.xl, gap: space.lg, position: 'relative' }}>
              {isLocked ? (
                // Just the first few lines, then the gate — never enough of a short article to read
                // it whole. One Text so the line clamp counts real lines across paragraph breaks.
                visibleParagraphs.length > 0 && (
                  <Text style={readingTextStyle} numberOfLines={LOCKED_PREVIEW_LINES} ellipsizeMode="tail">
                    {lockedPreviewText(visibleParagraphs)}
                  </Text>
                )
              ) : (
                visibleParagraphs.map((p, i) => (
                  <Text key={i} style={readingTextStyle}>
                    {p}
                  </Text>
                ))
              )}
              {/* Fades the truncated preview into the lock card below it, instead of the text
                  just stopping mid-paragraph with no visual link to what follows. */}
              {isLocked && (
                <LinearGradient
                  colors={[transparentVariant(theme.bg), theme.bg]}
                  // One line tall: with only three lines of preview, the old fixed 90px fade
                  // would have washed out nearly all of it.
                  style={[styles.previewFade, { height: readingLineHeight }]}
                  pointerEvents="none"
                />
              )}
            </View>
          )}

          {isLocked && (
            <View style={styles.lockCardWrap}>
              <View style={[styles.lockCard, { backgroundColor: theme.bgCard, borderColor: theme.rule }]}>
                {(() => {
                  // Stage-specific copy is editorially managed (wp-admin → BusinessDay App →
                  // Paywall Copy) — it only changes wording, never the gating decision itself,
                  // which always comes live from AeroPaywall's `stage`.
                  // `isLocked` (this block's guard) is derived from `stage !== 'open'`, so TS
                  // already narrows `stage` here to the three locked stages.
                  // Found live (web SDK had the same bug): the funnel's stages advance on device
                  // view count, not on completing the prior stage — a reader can reach
                  // profile_prompt having never actually registered, most commonly now that
                  // Hybrid-scope free articles count toward the same limit as premium ones. Aim
                  // that case at signup instead: there's no profile to complete for someone who
                  // was never asked to create an account, and ProfileScreen has no
                  // signed-out guard at all — it would just show every field as empty with no
                  // real way forward. profile_prompt only ever makes sense for `authUser`.
                  const effectiveStage = stage === 'profile_prompt' && !authUser ? 'register_prompt' : stage;
                  const copy = appConfig?.paywallCopy[effectiveStage];
                  const fallback = {
                    register_prompt: { headline: 'Create a free account to keep reading', body: 'Sign up to continue.', buttonLabel: 'Sign up free', offerBadge: '' },
                    profile_prompt: { headline: 'Complete your profile', body: 'Tell us a bit more about you to keep reading free articles.', buttonLabel: 'Complete profile', offerBadge: '' },
                    paid_lock: {
                      headline: 'Subscribe to keep reading',
                      body: 'This story is for subscribers. Unlock unlimited access to BusinessDay.',
                      buttonLabel: 'Learn more',
                      offerBadge: '',
                    },
                  } as const;
                  const resolved = copy ?? fallback[effectiveStage];
                  // paid_lock can be reached signed-out too (the local fallback stage computation
                  // above this block doesn't check authUser, and the server's own entitlement
                  // logic doesn't guarantee register_prompt always comes first) — sign in first,
                  // then the real plan cards, never the old direct-to-website checkout link.
                  const onPress = () => {
                    if (effectiveStage === 'register_prompt') navigation.navigate('Auth', { mode: 'signup' });
                    else if (effectiveStage === 'profile_prompt') navigation.navigate('Profile');
                    else if (!authUser) navigation.navigate('Auth', { mode: 'login' });
                    else navigation.navigate('SubscriptionPlans');
                  };
                  return (
                    <>
                      <View style={[styles.lockIconWrap, { backgroundColor: theme.accentTint }]}>
                        <Feather name="lock" size={18} color={theme.accent} />
                      </View>
                      {!!resolved.offerBadge && (
                        <View style={[styles.offerBadge, { backgroundColor: theme.accentTint, marginTop: space.md }]}>
                          <Text style={[type.caption, { color: theme.accentDeep, fontFamily: fontFamily.uiBold }]}>
                            {resolved.offerBadge}
                          </Text>
                        </View>
                      )}
                      <Text style={[type.sectionHeadline, { color: theme.ink, marginTop: space.md, textAlign: 'center' }]}>
                        {resolved.headline}
                      </Text>
                      <Text style={[type.bodyUI, { color: theme.inkMuted, marginTop: space.sm, textAlign: 'center' }]}>
                        {resolved.body}
                      </Text>
                      <View style={{ marginTop: space.lg, alignSelf: 'stretch' }}>
                        <Button label={resolved.buttonLabel} onPress={onPress} fullWidth />
                      </View>
                      {!authUser && effectiveStage !== 'register_prompt' && (
                        <Pressable onPress={() => navigation.navigate('Auth', { mode: 'signup' })} style={{ marginTop: space.sm }} accessibilityRole="button">
                          <Text style={[type.caption, { color: theme.inkFaint, textAlign: 'center', textDecorationLine: 'underline' }]}>
                            Don't have an account? Create one
                          </Text>
                        </Pressable>
                      )}
                    </>
                  );
                })()}
              </View>
            </View>
          )}

          {!isLocked && <AdSlot placement="article_body" />}

          {/* "Related News" — same rule the website applies server-side (single-default.php):
              shown only for an unlocked post, sourced from shared tags. */}
          {!isLocked && related.byTag.length > 0 && (
            <View style={{ marginTop: space.xl }}>
              <Text style={[type.sectionHeadline, { color: theme.ink }]}>Related News</Text>
              <View style={{ marginTop: space.sm }}>
                {related.byTag.map((a) => (
                  <Pressable
                    key={a.id}
                    onPress={() => navigation.push('ArticleReader', { articleId: a.id })}
                    accessibilityRole="button"
                    style={{ paddingVertical: space.sm }}
                  >
                    <Text style={[type.bodyUI, { color: theme.accentDeep }]}>{a.headline}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          )}

          {/* Real subscription-service comment thread for this post (comments.ts) — public to
              read, signed-in to post/reply/delete. One reply level deep, matching the backend's
              own cap. */}
          <View style={[styles.commentsSection, { borderColor: theme.rule }]}>
            <Text style={[type.sectionHeadline, { color: theme.ink }]}>
              Comments {totalCommentCount > 0 ? `(${totalCommentCount})` : ''}
            </Text>

            {commentsLoading ? (
              <Text style={[type.bodyUI, { color: theme.inkMuted, marginTop: space.sm }]}>Loading comments…</Text>
            ) : comments.length === 0 ? (
              <Text style={[type.bodyUI, { color: theme.inkMuted, marginTop: space.sm }]}>
                No comments yet — be the first to share your thoughts.
              </Text>
            ) : (
              <View style={{ marginTop: space.md, gap: space.lg }}>
                {comments.map((c) => (
                  <View key={c.id}>
                    <View style={styles.commentRow}>
                      <View style={[styles.commentAvatar, { backgroundColor: theme.accent }]}>
                        <Text style={[type.caption, { color: '#fff' }]}>
                          {c.author.displayName.charAt(0).toUpperCase()}
                        </Text>
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={[type.label, { color: theme.ink }]}>
                          {c.author.displayName}{' '}
                          <Text style={[type.caption, { color: theme.inkFaint }]}>
                            · {new Date(c.createdAt).toLocaleDateString()}
                          </Text>
                        </Text>
                        <Text style={[type.bodyUI, { color: theme.inkMuted, marginTop: 2 }]}>{c.body}</Text>
                        <View style={{ flexDirection: 'row', gap: space.lg, marginTop: space.xs }}>
                          <Pressable
                            onPress={() => setReplyingTo({ id: c.id, authorName: c.author.displayName })}
                            hitSlop={8}
                            accessibilityRole="button"
                          >
                            <Text style={[type.caption, { color: theme.accentDeep }]}>Reply</Text>
                          </Pressable>
                          {mineIds.current.has(c.id) && (
                            <Pressable onPress={() => removeComment(c.id, null)} hitSlop={8} accessibilityRole="button">
                              <Text style={[type.caption, { color: theme.marketDown }]}>Delete</Text>
                            </Pressable>
                          )}
                        </View>
                      </View>
                    </View>

                    {c.replies.length > 0 && (
                      <View style={{ marginTop: space.md, marginLeft: 44, gap: space.md }}>
                        {c.replies.map((r) => (
                          <View key={r.id} style={styles.commentRow}>
                            <View style={[styles.commentAvatar, { backgroundColor: theme.inkMuted, width: 26, height: 26, borderRadius: 13 }]}>
                              <Text style={[type.caption, { color: '#fff' }]}>
                                {r.author.displayName.charAt(0).toUpperCase()}
                              </Text>
                            </View>
                            <View style={{ flex: 1 }}>
                              <Text style={[type.label, { color: theme.ink }]}>
                                {r.author.displayName}{' '}
                                <Text style={[type.caption, { color: theme.inkFaint }]}>
                                  · {new Date(r.createdAt).toLocaleDateString()}
                                </Text>
                              </Text>
                              <Text style={[type.bodyUI, { color: theme.inkMuted, marginTop: 2 }]}>{r.body}</Text>
                              {mineIds.current.has(r.id) && (
                                <Pressable
                                  onPress={() => removeComment(r.id, c.id)}
                                  hitSlop={8}
                                  accessibilityRole="button"
                                  style={{ marginTop: space.xs, alignSelf: 'flex-start' }}
                                >
                                  <Text style={[type.caption, { color: theme.marketDown }]}>Delete</Text>
                                </Pressable>
                              )}
                            </View>
                          </View>
                        ))}
                      </View>
                    )}
                  </View>
                ))}

                {nextCommentsCursor && (
                  <Pressable onPress={loadMoreComments} hitSlop={8} accessibilityRole="button" style={{ alignSelf: 'center' }}>
                    <Text style={[type.label, { color: theme.accentDeep }]}>Load more comments</Text>
                  </Pressable>
                )}
              </View>
            )}

            {replyingTo && (
              <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: space.lg }}>
                <Text style={[type.caption, { color: theme.inkMuted, flex: 1 }]}>
                  Replying to {replyingTo.authorName}
                </Text>
                <Pressable onPress={() => setReplyingTo(null)} hitSlop={8} accessibilityRole="button">
                  <Text style={[type.caption, { color: theme.accentDeep }]}>Cancel</Text>
                </Pressable>
              </View>
            )}
            <Pressable
              onPress={!authUser ? () => navigation.navigate('Auth', { mode: 'login' }) : undefined}
              accessibilityRole={!authUser ? 'button' : undefined}
              accessibilityLabel={!authUser ? 'Log in to comment' : undefined}
              style={[styles.commentInputRow, { borderColor: theme.rule, marginTop: replyingTo ? space.sm : space.lg }]}
            >
              <TextInput
                value={commentDraft}
                onChangeText={setCommentDraft}
                placeholder={authUser ? 'Add a comment...' : 'Log in to comment'}
                placeholderTextColor={theme.inkFaint}
                editable={!!authUser && !postingComment}
                // Signed out, this input is read-only — pointerEvents="none" lets the tap fall
                // through to the wrapping Pressable above instead of being swallowed here, so the
                // placeholder text is a real tap target to Auth, not just instructional copy.
                pointerEvents={authUser ? 'auto' : 'none'}
                style={[type.bodyUI, { flex: 1, color: theme.ink }]}
                multiline
                onSubmitEditing={submitComment}
              />
              <Pressable
                onPress={authUser ? submitComment : () => navigation.navigate('Auth', { mode: 'login' })}
                disabled={postingComment}
                accessibilityRole="button"
                accessibilityLabel={authUser ? 'Post comment' : 'Log in to comment'}
              >
                <Feather name="send" size={20} color={authUser ? theme.accent : theme.inkFaint} />
              </Pressable>
            </Pressable>
          </View>

          {/* "You Might Also Like" — sourced from shared primary category, shown regardless of
              lock state (matches the website: no gating check on this block, unlike Related
              News above). */}
          {related.byCategory.length > 0 && (
            <View style={{ marginTop: layout.sectionGap }}>
              <Text style={[type.sectionHeadline, { color: theme.ink }]}>You Might Also Like</Text>
              <View style={{ marginTop: space.md }}>
                {related.byCategory.map((a) => (
                  <ArticleCard key={a.id} article={a} onPress={() => navigation.push('ArticleReader', { articleId: a.id })} />
                ))}
              </View>
            </View>
          )}
        </View>
      </Screen>

      {/* Sia, the AI reading assistant — a subscriber perk (see SiaPanel.tsx). Shown only once the server has said
          this article is open to the reader: until then `stage` is a guess, and a locked article would flash the
          button for a moment before its paywall prompt appears (which it must never compete with). Absent entirely
          unless EXPO_PUBLIC_SIA_BASE_URL is set for this build. */}
      {entitlement !== null && !isLocked && (
        <SiaPanel articleId={article.id} articleHeadline={article.headline} articleUrl={article.sourceUrl} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  progressTrack: { height: 2, width: '100%' },
  progressFill: { height: 2 },
  actionRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: space.lg,
    paddingHorizontal: space.lg,
    paddingTop: space.md,
  },
  commentAction: { flexDirection: 'row', alignItems: 'center' },
  featuredImage: { aspectRatio: 16 / 9, borderRadius: radius.card, marginTop: space.lg, overflow: 'hidden' },
  funnelCounter: { borderRadius: radius.button, paddingVertical: space.xs, paddingHorizontal: space.md, marginTop: space.md, alignSelf: 'flex-start' },
  translateBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: radius.button,
    padding: space.sm,
    marginBottom: space.md,
  },
  lockCardWrap: { marginTop: space.lg },
  lockCard: { borderWidth: 1, borderRadius: radius.card, padding: space.xl, alignItems: 'center' },
  lockIconWrap: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  offerBadge: { borderRadius: radius.button, paddingVertical: space.xs, paddingHorizontal: space.md },
  previewFade: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  // Bug found live: borderColor was a hardcoded translucent black (#00000014), invisible/wrong
  // against a dark-mode background — the real color is applied inline at the usage site (theme.rule).
  commentsSection: { marginTop: layout.sectionGap, paddingTop: space.lg, borderTopWidth: 1 },
  commentRow: { flexDirection: 'row', gap: space.md },
  commentAvatar: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  commentInputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: space.sm,
    borderWidth: 1,
    borderRadius: radius.card,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    marginTop: space.lg,
  },
});
