import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../../navigation/types';
import { Button } from '../../components/Button';
import { GlassSheet } from '../../components/GlassSheet';
import { useAppState } from '../../state/AppState';
import { useAppConfig } from '../../hooks/useAppConfig';
import { fontFamily, radius, space, type, useTheme } from '../../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'Paywall'>;

// Purchasing is back via each store's own billing (RevenueCat) — see SubscriptionPlansScreen.tsx
// — but only through that screen's real plan cards, never a plan/price card here: Apple rejected
// 2.0.0 under Guideline 3.1.1 for exactly that shape, and Google Play pulled the Android build to
// India/Russia-only over the same pattern. Every known caller now sends an authed-but-unsubscribed
// reader straight to SubscriptionPlans instead of here (SiaPanel, ArticleReaderScreen,
// SettingsScreen), so in practice this screen only ever renders for a signed-out reader — the
// authed branch below is a harmless fallback, not an expected path.
const FALLBACK_COPY = {
  headline: 'This story is for subscribers',
  body: 'Already subscribe? Sign in to keep reading.',
  offerBadge: '',
};

export function PaywallScreen({ navigation }: Props) {
  const { theme } = useTheme();
  const { authUser } = useAppState();
  const appConfig = useAppConfig();
  const copy = appConfig?.paywallCopy.paid_lock ?? FALLBACK_COPY;

  return (
    <View style={styles.container}>
      <Pressable
        style={StyleSheet.absoluteFill}
        onPress={() => navigation.goBack()}
        accessibilityRole="button"
        accessibilityLabel="Dismiss"
      />
      <GlassSheet style={styles.sheet}>
        {!!copy.offerBadge && (
          <View style={[styles.offerBadge, { backgroundColor: theme.accentTint }]}>
            <Text style={[type.caption, { color: theme.accentDeep, fontFamily: fontFamily.uiBold }]}>{copy.offerBadge}</Text>
          </View>
        )}
        <Text style={[type.articleHeadline, { color: theme.ink, marginTop: copy.offerBadge ? space.sm : 0 }]}>{copy.headline}</Text>
        <Text style={[type.bodyUI, { color: theme.inkMuted, marginTop: space.sm }]}>{copy.body}</Text>

        <View style={{ marginTop: space.xl, gap: space.md }}>
          {authUser ? (
            <>
              <Button label="See plans" onPress={() => navigation.navigate('SubscriptionPlans')} fullWidth />
              <Text style={[type.bodyUI, { color: theme.inkMuted, textAlign: 'center' }]}>
                Not seeing your subscription? Make sure you're signed in with the same account you subscribed with.
              </Text>
            </>
          ) : (
            <Button label="Sign in" onPress={() => navigation.navigate('Auth', { mode: 'login' })} fullWidth />
          )}
          {!authUser && (
            <Text style={[type.caption, { color: theme.inkFaint, textAlign: 'center' }]}>
              Don't have an account? Create one at businessday.ng
            </Text>
          )}
          <Pressable onPress={() => navigation.goBack()}>
            <Text style={[type.bodyUI, { color: theme.inkMuted, textAlign: 'center' }]}>Maybe later</Text>
          </Pressable>
        </View>
        <Text style={[type.mono, { color: theme.inkFaint, textAlign: 'center', marginTop: space.lg }]}>
          SUBSCRIPTIONS ARE MANAGED ON BUSINESSDAY.NG
        </Text>
      </GlassSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(17,17,17,0.45)' },
  sheet: { padding: space.xl, paddingBottom: space.xxxl },
  offerBadge: { borderRadius: radius.button, paddingVertical: space.xs, paddingHorizontal: space.md, alignSelf: 'flex-start' },
});
