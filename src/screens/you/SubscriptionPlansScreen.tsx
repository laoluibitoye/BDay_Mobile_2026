import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Platform, Text, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { PurchasesOfferings, PurchasesPackage } from 'react-native-purchases';
import type { RootStackParamList } from '../../navigation/types';
import { Screen } from '../../components/Screen';
import { AppHeader } from '../../components/AppHeader';
import { Button } from '../../components/Button';
import { useAppState } from '../../state/AppState';
import { confirmCancelSubscription } from '../../lib/confirmCancelSubscription';
import { cancelSubscription } from '../../lib/api/auth';
import { getPlans } from '../../lib/api/checkout';
import type { Plan } from '../../lib/api/types';
import { getOfferings, purchasePackage, restorePurchases } from '../../lib/revenueCat';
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
  const { authUser, isSubscribed, refreshSession } = useAppState();

  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [offerings, setOfferings] = useState<PurchasesOfferings | null>(null);
  const [plansLoading, setPlansLoading] = useState(true);
  const [purchasingPlanId, setPurchasingPlanId] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    if (!authUser || isSubscribed) return;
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
    // any field on the session object changes (e.g. a background refreshSession() tick).
  }, [authUser?.id, isSubscribed]);

  const cancel = () => {
    confirmCancelSubscription(async () => {
      const subscriptionId = authUser?.subscription?.id;
      if (!subscriptionId) return;
      try {
        await cancelSubscription(subscriptionId);
      } finally {
        await refreshSession();
      }
    });
  };

  const subscribe = async (plan: Plan, pkg: PurchasesPackage) => {
    setPurchasingPlanId(plan.id);
    try {
      const result = await purchasePackage(pkg);
      if (result.activated) {
        await refreshSession();
      } else if (!result.userCancelled) {
        Alert.alert("Couldn't complete purchase", 'Please try again, or contact support if this keeps happening.');
      }
    } finally {
      setPurchasingPlanId(null);
    }
  };

  const restore = async () => {
    setRestoring(true);
    try {
      const ok = await restorePurchases();
      await refreshSession();
      if (!ok) {
        Alert.alert("Couldn't restore purchases", 'Please try again, or contact support if this keeps happening.');
      }
    } finally {
      setRestoring(false);
    }
  };

  return (
    <Screen header={<AppHeader variant="compact" title="Subscription" showBack />}>
      <View style={{ padding: space.lg }}>
        <Text style={[type.bodyUI, { color: theme.inkMuted }]}>
          {isSubscribed
            ? `You're on ${authUser?.subscription?.planName}. Manage or cancel below.`
            : "You're on the free plan."}
        </Text>

        {!authUser && (
          <>
            <View style={{ marginTop: space.xl }}>
              <Button label="Sign in" onPress={() => navigation.navigate('Auth', { mode: 'login' })} fullWidth />
            </View>
            <Text style={[type.caption, { color: theme.inkFaint, marginTop: space.lg, textAlign: 'center' }]}>
              Subscriptions are managed on businessday.ng. Already subscribed? Sign in with the same account.
            </Text>
            <Text style={[type.caption, { color: theme.inkFaint, marginTop: space.xs, textAlign: 'center' }]}>
              Don't have an account? Create one at businessday.ng
            </Text>
          </>
        )}

        {authUser && !isSubscribed && (
          <View style={{ marginTop: space.xl, gap: space.md }}>
            {plansLoading ? (
              <ActivityIndicator color={theme.accent} size="large" />
            ) : plans && plans.length > 0 ? (
              plans.map((plan) => {
                const pkg = matchPackage(plan, offerings);
                const intro = pkg ? introOfferLabel(pkg) : null;
                return (
                  <View key={plan.id} style={{ borderWidth: 1, borderColor: theme.rule, borderRadius: radius.card, padding: space.lg }}>
                    <Text style={[type.sectionHeadline, { color: theme.ink }]}>{plan.name}</Text>
                    <Text style={[type.label, { color: theme.accent, marginTop: 4 }]}>
                      {pkg ? pkg.product.priceString : `NGN ${Number(plan.priceNgn).toLocaleString()}`}
                      <Text style={[type.caption, { color: theme.inkMuted }]}> / {plan.durationDays} days</Text>
                    </Text>
                    {intro && <Text style={[type.caption, { color: theme.accentDeep, marginTop: 4 }]}>{intro}</Text>}
                    {plan.featureBullets.length > 0 && (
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
                        label={pkg ? 'Subscribe' : 'Not yet available'}
                        onPress={pkg ? () => subscribe(plan, pkg) : undefined}
                        disabled={!pkg || purchasingPlanId !== null}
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
          </View>
        )}

        {authUser && (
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

        {isSubscribed && (
          <View style={{ marginTop: space.md }}>
            <Button label="Cancel subscription" variant="secondary" onPress={cancel} fullWidth />
          </View>
        )}
      </View>
    </Screen>
  );
}
