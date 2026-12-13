import React, { useState } from 'react';
import { Alert, Text, View } from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../../navigation/types';
import { Screen } from '../../components/Screen';
import { AppHeader } from '../../components/AppHeader';
import { MenuRow } from '../../components/MenuRow';
import { Button } from '../../components/Button';
import { useAppState } from '../../state/AppState';
import { confirmCancelSubscription } from '../../lib/confirmCancelSubscription';
import { cancelSubscription } from '../../lib/api/auth';
import { restorePurchases, showManageSubscriptions } from '../../lib/revenueCat';
import { waitForActiveSubscription } from '../../lib/waitForSubscriptionSync';
import { radius, space, type, useTheme } from '../../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'ManageSubscription'>;

export function ManageSubscriptionScreen({ navigation }: Props) {
  const { theme } = useTheme();
  const { authUser, isSubscribed, refreshSession, setAuthUser } = useAppState();
  // isSubscribed is derived from authUser.subscription?.status === 'active', so
  // authUser.subscription is guaranteed non-null whenever this branch renders below.
  const subscription = authUser?.subscription ?? null;
  const storeGateway = subscription?.gateway === 'apple' || subscription?.gateway === 'google';
  const [restoring, setRestoring] = useState(false);

  // Neither store lets our backend cancel an Apple/Google subscription on the reader's behalf —
  // for those two gateways this hands off to the store's own management sheet instead of calling
  // the cancel endpoint, which would otherwise just flip a local DB flag while the store keeps
  // billing the reader. See revenueCat.ts's showManageSubscriptions().
  const manageOrCancel = () => {
    if (storeGateway) {
      void showManageSubscriptions();
      return;
    }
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
    <Screen header={<AppHeader variant="compact" title="Manage subscription" showBack />}>
      <View style={{ padding: space.lg }}>
        {isSubscribed ? (
          <>
            <View
              style={{
                borderWidth: 1,
                borderColor: theme.accent,
                borderRadius: radius.card,
                padding: space.lg,
                backgroundColor: theme.accentTint,
              }}
            >
              <Text style={[type.mono, { color: theme.accentDeep }]}>CURRENT PLAN</Text>
              <Text style={[type.sectionHeadline, { color: theme.ink, marginTop: space.xs }]}>{subscription?.planName}</Text>
              <Text style={[type.bodyUI, { color: theme.inkMuted, marginTop: 2 }]}>
                {subscription?.autoRenew ? 'Renews' : 'Expires'}{' '}
                {subscription ? new Date(subscription.expiresAt).toLocaleDateString() : ''}
              </Text>
              {subscription && !subscription.autoRenew && (
                <Text style={[type.caption, { color: theme.marketDown, marginTop: 2 }]}>Auto-renew is off</Text>
              )}
            </View>

            <View style={{ marginTop: space.xl }}>
              <MenuRow icon="repeat" label="Change plan" onPress={() => navigation.navigate('SubscriptionPlans')} />
              <MenuRow icon="file-text" label="Billing history" onPress={() => navigation.navigate('BillingHistory')} />
              <MenuRow
                icon="refresh-cw"
                label="Restore purchases"
                value={restoring ? 'Restoring…' : undefined}
                disabled={restoring}
                onPress={restore}
              />
              {/* Gifting and company-account (B2B seat) upgrades are out of the native-IAP scope —
                  neither maps to a single store subscription product — so they stay on the web
                  checkout path indefinitely. GiftSubscriptionScreen/UpgradeAccountScreen still
                  exist, just unreachable from here. */}
              {authUser?.org && <MenuRow icon="briefcase" label="Team" onPress={() => navigation.navigate('Team')} />}
            </View>

            <View style={{ marginTop: space.xl }}>
              <Button
                label={storeGateway ? 'Manage subscription' : 'Cancel subscription'}
                variant="secondary"
                onPress={manageOrCancel}
                fullWidth
              />
              <Text style={[type.caption, { color: theme.inkMuted, marginTop: space.sm, textAlign: 'center' }]}>
                You'll keep Premium access until the end of the current billing period.
              </Text>
            </View>
          </>
        ) : (
          <>
            <Text style={[type.bodyUI, { color: theme.inkMuted }]}>
              You're on the free plan. Already subscribed on businessday.ng? Make sure you're signed in with the
              same account.
            </Text>
            <View style={{ marginTop: space.lg }}>
              <Button label="See plans" onPress={() => navigation.navigate('SubscriptionPlans')} fullWidth />
            </View>
            <View style={{ marginTop: space.xl }}>
              <MenuRow icon="file-text" label="Billing history" onPress={() => navigation.navigate('BillingHistory')} />
              <MenuRow
                icon="refresh-cw"
                label="Restore purchases"
                value={restoring ? 'Restoring…' : undefined}
                disabled={restoring}
                onPress={restore}
              />
              {authUser?.org && <MenuRow icon="briefcase" label="Team" onPress={() => navigation.navigate('Team')} />}
            </View>
          </>
        )}
      </View>
    </Screen>
  );
}
