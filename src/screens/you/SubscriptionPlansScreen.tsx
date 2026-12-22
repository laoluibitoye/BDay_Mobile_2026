import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, AppState, Linking, Platform, Pressable, Text, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { PurchasesOfferings, PurchasesPackage } from 'react-native-purchases';
import type { RootStackParamList } from '../../navigation/types';
import { Screen } from '../../components/Screen';
import { AppHeader } from '../../components/AppHeader';
import { Button } from '../../components/Button';
import { useAppState } from '../../state/AppState';
import { getPlans } from '../../lib/api/checkout';
import type { Plan } from '../../lib/api/types';
import {
  getOfferings,
  googlePlayRedeemUrl,
  onCustomerInfoUpdate,
  presentOfferCodeSheet,
  purchasePackage,
  restoreAndCheck,
  restorePurchases,
} from '../../lib/revenueCat';
import { waitForActiveSubscription } from '../../lib/waitForSubscriptionSync';
import { radius, space, type, useTheme } from '../../theme';

// B2B plans are never sold via RevenueCat (no clean mapping to a single store subscription
// product — see the Native Purchase Rollout plan's scope boundary), so getPlans() may still
// include one (it only filters active/appOnly, not isB2b) — filtered out here, never shown as
// something to buy in this screen.
function consumerPlans(plans: Plan[]): Plan[] {
  return plans.filter((p) => !p.isB2b);
}

// Google splits a subscription into a product id and a base plan id, reported back as one
// `productId:basePlanId` string on the matched package's product (confirmed directly against the
// installed SDK's own type definitions) — Apple's is just the one id. No match (the admin console
// hasn't recorded this plan's store product yet) means this plan simply can't be bought here yet.
function matchPackage(plan: Plan, offerings: PurchasesOfferings | null): PurchasesPackage | null {
  const packages = offerings?.current?.availablePackages;
  if (!packages) return null;
  const targetId =
    Platform.OS === 'ios'
      ? plan.appleProductId
      : plan.googleProductId && plan.googleBasePlanId
        ? `${plan.googleProductId}:${plan.googleBasePlanId}`
        : null;
  if (!targetId) return null;
  return packages.find((pkg) => pkg.product.identifier === targetId) ?? null;
}

// Display-only — the store (via whatever Introductory Offer/Free trial is configured on the
// product itself, see the rollout plan's Phase 0 step 6) is what actually applies this for a real
// purchase, not anything this app computes.
function introOfferLabel(pkg: PurchasesPackage): string | null {
  const intro = pkg.product.introPrice;
  if (!intro) return null;
  const unit = intro.periodUnit.toLowerCase() + (intro.cycles > 1 ? 's' : '');
  if (intro.price === 0) return `Free for the first ${intro.cycles} ${unit}`;
  return `${intro.priceString} for the first ${intro.cycles} ${unit}, then ${pkg.product.priceString}`;
}

export function SubscriptionPlansScreen() {
  const { theme } = useTheme();
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const { authUser, isSubscribed, refreshSession, setAuthUser } = useAppState();

  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [offerings, setOfferings] = useState<PurchasesOfferings | null>(null);
  const [plansLoading, setPlansLoading] = useState(true);
  const [purchasingPlanId, setPurchasingPlanId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [checkingCode, setCheckingCode] = useState(false);
  // Whatever is waiting for a redeemed code to arrive (a RevenueCat listener on iOS, an app-
  // returns-to-foreground listener on Android): stopped when the screen closes.
  const stopWaitingForCode = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWaitingForCode.current?.(), []);

  useEffect(() => {
    if (!authUser) return;
    let cancelled = false;
    Promise.all([getPlans().catch(() => []), getOfferings()]).then(([p, o]) => {
      if (cancelled) return;
      setPlans(consumerPlans(p));
      setOfferings(o);
      setPlansLoading(false);
    });
    return () => {
      cancelled = true;
    };
    // authUser.id, not authUser itself — this only needs to run once per sign-in, not every time
    // any field on the session object changes (e.g. a background refreshSession() tick). Loaded
    // for a subscriber too now, not just a free reader — "Change plan" (ManageSubscriptionScreen)
    // lands here and needs the same plan/offerings list to let them switch.
  }, [authUser?.id]);

  const subscribe = async (plan: Plan, pkg: PurchasesPackage) => {
    setPurchasingPlanId(plan.id);
    try {
      const result = await purchasePackage(pkg);
      if (result.activated) {
        // Already subscribed to something else = a switch, not a first-time purchase — the old
        // plan is still `active` until the webhook applies the change, so waitForActiveSubscription
        // needs to be told which plan to actually wait for (see its own comment).
        const activated = await waitForActiveSubscription(setAuthUser, isSubscribed ? { id: plan.id, name: plan.name } : undefined);
        if (!activated) {
          Alert.alert(
            'Purchase successful',
            "Your payment went through — it can take a minute to show up here. If it still hasn't after a few minutes, try Restore purchases.",
          );
          await refreshSession();
        }
      } else if (!result.userCancelled) {
        Alert.alert("Couldn't complete purchase", 'Please try again, or contact support if this keeps happening.');
      }
    } finally {
      setPurchasingPlanId(null);
    }
  };

  // A redeemed code shows up as a purchase a moment later; once it has reached our backend, the
  // reader is subscribed like after any purchase.
  const confirmRedeemedCode = async () => {
    setCheckingCode(true);
    try {
      const activated = await waitForActiveSubscription(setAuthUser);
      if (activated) {
        Alert.alert('Code redeemed', 'Your subscription is active. Enjoy BusinessDay.');
      } else {
        await refreshSession();
      }
    } finally {
      setCheckingCode(false);
    }
  };

  const redeemCode = async () => {
    stopWaitingForCode.current?.();
    if (Platform.OS === 'ios') {
      // Listen first: the sheet resolves as soon as it is shown, and the redemption is reported
      // through RevenueCat afterwards. Only an update that shows a live subscription is a
      // redeemed code; RevenueCat also reports unrelated refreshes.
      let stop: () => void = () => undefined;
      stop = onCustomerInfoUpdate((hasActiveSubscription) => {
        if (!hasActiveSubscription) return;
        stop();
        stopWaitingForCode.current = null;
        void confirmRedeemedCode();
      });
      stopWaitingForCode.current = () => stop();
      const shown = await presentOfferCodeSheet();
      if (!shown) {
        stop();
        stopWaitingForCode.current = null;
        Alert.alert("Couldn't open code redemption", 'Please try again, or contact support if this keeps happening.');
      }
      return;
    }
    // Android: Google Play promo codes are redeemed in the Play Store. When the reader comes back
    // to the app, restore picks up the new purchase (RevenueCat then tells our backend).
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      sub.remove();
      stopWaitingForCode.current = null;
      void (async () => {
        setCheckingCode(true);
        try {
          // Nothing live in the store: they came back without redeeming, nothing to wait for.
          if (await restoreAndCheck()) await confirmRedeemedCode();
        } finally {
          setCheckingCode(false);
        }
      })();
    });
    stopWaitingForCode.current = () => sub.remove();
    try {
      await Linking.openURL(googlePlayRedeemUrl());
    } catch {
      sub.remove();
      stopWaitingForCode.current = null;
      Alert.alert("Couldn't open Google Play", 'Open the Play Store app, tap your profile, then Payments & subscriptions › Redeem code.');
    }
  };

  const restore = async () => {
    setRestoring(true);
    try {
      const ok = await restorePurchases();
      if (!ok) {
        Alert.alert("Couldn't restore purchases", 'Please try again, or contact support if this keeps happening.');
        return;
      }
      const activated = await waitForActiveSubscription(setAuthUser);
      if (!activated) {
        Alert.alert('No active subscription found', "We didn't find a purchase to restore for this account.");
        await refreshSession();
      }
    } finally {
      setRestoring(false);
    }
  };

  return (
    <Screen header={<AppHeader variant="compact" title="Subscription" showBack />}>
      <View style={{ padding: space.lg }}>
        <Text style={[type.bodyUI, { color: theme.inkMuted }]}>
          {isSubscribed ? `You're on ${authUser?.subscription?.planName}. Pick a different plan below.` : "You're on the free plan."}
        </Text>

        {!authUser && (
          <>
            <View style={{ marginTop: space.xl }}>
              <Button label="Sign in" onPress={() => navigation.navigate('Auth', { mode: 'login' })} fullWidth />
            </View>
            <Text style={[type.caption, { color: theme.inkFaint, marginTop: space.lg, textAlign: 'center' }]}>
              Already subscribed? Sign in with the same account to see your plan.
            </Text>
            <Pressable onPress={() => navigation.navigate('Auth', { mode: 'signup' })} style={{ marginTop: space.xs }} accessibilityRole="button">
              <Text style={[type.caption, { color: theme.inkFaint, textAlign: 'center', textDecorationLine: 'underline' }]}>
                Don't have an account? Create one
              </Text>
            </Pressable>
          </>
        )}

        {authUser && (
          <View style={{ marginTop: space.xl, gap: space.md }}>
            {plansLoading ? (
              <ActivityIndicator color={theme.accent} size="large" />
            ) : plans && plans.length > 0 ? (
              plans.map((plan) => {
                const pkg = matchPackage(plan, offerings);
                const intro = pkg ? introOfferLabel(pkg) : null;
                // Matching on planId (falling back to name — older sessions predating the
                // planId field on MeSubscription) is what turns this into a switch-plan picker
                // once subscribed, not just a buy-for-the-first-time list: the current plan is
                // marked and un-tappable, every other plan is a real upgrade/downgrade/crossgrade
                // via the same purchasePackage() call — both stores handle the proration
                // themselves for a product already in the subscriber's own group, and for a
                // non-store (web) subscriber this simply activates a new native subscription,
                // which the backend's existing "expire other active subscriptions" webhook logic
                // (Phase 4 — last payment wins) already supersedes the old one with.
                const isCurrentPlan =
                  isSubscribed &&
                  (plan.id === authUser?.subscription?.planId || plan.name === authUser?.subscription?.planName);
                const buttonLabel = isCurrentPlan
                  ? 'Current plan'
                  : pkg
                    ? isSubscribed
                      ? 'Switch to this plan'
                      : 'Subscribe'
                    : 'Not yet available';
                return (
                  <View
                    key={plan.id}
                    style={{
                      borderWidth: 1,
                      borderColor: isCurrentPlan ? theme.accent : theme.rule,
                      borderRadius: radius.card,
                      padding: space.lg,
                    }}
                  >
                    {isCurrentPlan && <Text style={[type.mono, { color: theme.accentDeep }]}>CURRENT PLAN</Text>}
                    <Text style={[type.sectionHeadline, { color: theme.ink, marginTop: isCurrentPlan ? space.xs : 0 }]}>
                      {plan.name}
                    </Text>
                    <Text style={[type.label, { color: theme.accent, marginTop: 4 }]}>
                      {pkg ? pkg.product.priceString : `NGN ${Number(plan.priceNgn).toLocaleString()}`}
                      <Text style={[type.caption, { color: theme.inkMuted }]}> / {plan.durationDays} days</Text>
                    </Text>
                    {intro && <Text style={[type.caption, { color: theme.accentDeep, marginTop: 4 }]}>{intro}</Text>}
                    {plan.featureBullets && plan.featureBullets.length > 0 && (
                      <View style={{ marginTop: space.sm, gap: 2 }}>
                        {plan.featureBullets.map((b, i) => (
                          <Text key={i} style={[type.caption, { color: theme.inkMuted }]}>
                            • {b}
                          </Text>
                        ))}
                      </View>
                    )}
                    <View style={{ marginTop: space.md }}>
                      <Button
                        label={buttonLabel}
                        onPress={!isCurrentPlan && pkg ? () => subscribe(plan, pkg) : undefined}
                        disabled={isCurrentPlan || !pkg || purchasingPlanId !== null}
                        loading={purchasingPlanId === plan.id}
                        fullWidth
                      />
                    </View>
                  </View>
                );
              })
            ) : (
              <Text style={[type.bodyUI, { color: theme.inkMuted, textAlign: 'center' }]}>
                No plans available right now — check back shortly.
              </Text>
            )}
            {plans && plans.length > 0 && (
              <Text style={[type.caption, { color: theme.inkFaint, textAlign: 'center' }]}>
                Payment is charged to your {Platform.OS === 'ios' ? 'Apple ID' : 'Google Play'} account.
                Subscriptions auto-renew unless cancelled at least 24 hours before the end of the current period.
              </Text>
            )}
            {plans && plans.length > 0 && (
              <Pressable
                onPress={() => void redeemCode()}
                disabled={checkingCode}
                style={{ marginTop: space.xs, alignItems: 'center' }}
                accessibilityRole="button"
                accessibilityHint={Platform.OS === 'ios' ? "Opens Apple's offer code sheet" : "Opens Google Play's redeem page"}
              >
                {checkingCode ? (
                  <ActivityIndicator color={theme.accent} />
                ) : (
                  <Text style={[type.bodyUI, { color: theme.accent, textDecorationLine: 'underline' }]}>
                    {Platform.OS === 'ios' ? 'Redeem an App Store offer code' : 'Redeem a Google Play promo code'}
                  </Text>
                )}
              </Pressable>
            )}
          </View>
        )}

        {authUser && (
          <Pressable
            onPress={() => navigation.navigate('PrivacyTerms')}
            style={{ marginTop: space.md }}
            accessibilityRole="button"
          >
            <Text style={[type.caption, { color: theme.inkMuted, textAlign: 'center', textDecorationLine: 'underline' }]}>
              Terms of Use & Privacy Policy
            </Text>
          </Pressable>
        )}

        {/* Only reached while subscribed via ManageSubscriptionScreen's "Change plan" row (every
            other caller — Settings, SiaPanel, the article lock card, EEditions — only sends an
            authed-but-unsubscribed reader here), which already offers both of these one tap
            back — repeating them here would just duplicate that screen, not add a new path. */}
        {authUser && !isSubscribed && (
          <View style={{ marginTop: space.xl }}>
            <Button
              label="Restore purchases"
              variant="secondary"
              onPress={restore}
              disabled={restoring}
              loading={restoring}
              fullWidth
            />
          </View>
        )}
      </View>
    </Screen>
  );
}
