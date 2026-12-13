import Constants from 'expo-constants';
import { Platform } from 'react-native';
import type { PurchasesOfferings, PurchasesPackage } from 'react-native-purchases';

// Same class of problem usePushNotifications.ts's loadNotifications() already documents for
// expo-notifications: a plain `import Purchases from 'react-native-purchases'` at the top of this
// file throws on any install that hasn't been through `expo prebuild` + a native rebuild since
// this package was added — before a single line of this file's own code runs. Loaded lazily with
// `require(...)` inside a try/catch, only when actually needed, is the only way to keep an
// un-rebuilt install from crashing on launch. Only ever import *types* from 'react-native-purchases'
// at the top level (erased by the TS compiler, zero runtime import) — never a value/enum, which
// would reintroduce the exact crash this file exists to avoid.
type PurchasesModule = typeof import('react-native-purchases');

function loadPurchases(): PurchasesModule['default'] | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- must stay a lazy require, see comment above
    return (require('react-native-purchases') as PurchasesModule).default;
  } catch {
    return null;
  }
}

let configured = false;

// Called once at app boot (App.tsx), before AppStateProvider's mount-time refreshSession() could
// possibly call loginRevenueCat() below. RevenueCat's SDK key is public (safe to ship in a client
// binary, unlike the backend's webhook secret in RevenueCatSecretsService) — stored in app.json's
// extra alongside the existing eas.projectId, the one established place for app-wide static
// config. No-op (not an error) until that's filled in — i.e. for the entire lifetime of this
// commit, until the RevenueCat console/app.json setup (tracked separately) is done.
export function configureRevenueCat(): void {
  if (configured) return;
  const apiKey =
    Platform.OS === 'ios'
      ? (Constants.expoConfig?.extra?.revenueCatIosKey as string | undefined)
      : (Constants.expoConfig?.extra?.revenueCatAndroidKey as string | undefined);
  if (!apiKey) return;

  const Purchases = loadPurchases();
  if (!Purchases) return;

  try {
    Purchases.configure({ apiKey });
    configured = true;
  } catch {
    // native module not built into this install yet — IAP just stays unavailable
  }
}

// Ties RevenueCat's own app_user_id to the real backend User.id — subscription-service's
// activateFromRevenueCat() (the webhook handler) matches an incoming purchase back to a reader by
// this exact value, so it must be the same id the backend already knows, never a locally-generated
// one. Call after a successful refreshSession() (AppState.tsx), not at raw login, so this only
// ever runs once a real authUser.id exists — harmless to call again on every later refresh too
// (RevenueCat's logIn is idempotent for an already-identified user).
export async function loginRevenueCat(userId: string): Promise<void> {
  const Purchases = loadPurchases();
  if (!Purchases) return;
  try {
    await Purchases.logIn(userId);
  } catch {
    // native module not built yet, or RevenueCat isn't configured (no API key) — no-op either way
  }
}

// Call on logout (AppState.tsx) — a device shared between accounts must not keep showing the
// previous reader's entitlement under RevenueCat's own identity.
export async function logoutRevenueCat(): Promise<void> {
  const Purchases = loadPurchases();
  if (!Purchases) return;
  try {
    await Purchases.logOut();
  } catch {
    // already logged out (e.g. this device was never identified), or native module not built yet
  }
}

export async function getOfferings(): Promise<PurchasesOfferings | null> {
  const Purchases = loadPurchases();
  if (!Purchases) return null;
  try {
    return await Purchases.getOfferings();
  } catch {
    return null;
  }
}

export type PurchaseOutcome = { activated: true } | { activated: false; userCancelled: boolean };

// `userCancelled` is read off the thrown error's own (deprecated but still populated) boolean
// flag rather than importing PURCHASES_ERROR_CODE to compare against — that enum is a real value
// export from 'react-native-purchases', and importing any value (not just a type) from it at the
// top of this file would reintroduce the exact import-time crash risk this file is built to avoid.
export async function purchasePackage(pkg: PurchasesPackage): Promise<PurchaseOutcome> {
  const Purchases = loadPurchases();
  if (!Purchases) return { activated: false, userCancelled: false };
  try {
    await Purchases.purchasePackage(pkg);
    return { activated: true };
  } catch (err) {
    const userCancelled = Boolean((err as { userCancelled?: boolean } | null)?.userCancelled);
    return { activated: false, userCancelled };
  }
}

// Required by both App Store and Play Store review guidelines for any app selling IAP — re-syncs
// this device's entitlement from whatever the reader already owns (reinstall, new device, a
// purchase RevenueCat's webhook hasn't reached our backend for yet).
export async function restorePurchases(): Promise<boolean> {
  const Purchases = loadPurchases();
  if (!Purchases) return false;
  try {
    await Purchases.restorePurchases();
    return true;
  } catch {
    return false;
  }
}

// Neither store lets a third party (our backend included) cancel an Apple/Google subscription on
// a reader's behalf — this is the only real "cancel" path for one, and both stores' review
// guidelines require it be reachable from the app. Opens the native management sheet (App Store
// subscription settings on iOS 15+, the Play Store subscription page on Android); never call
// subscriptions.service's cancel endpoint for a gateway: 'apple'|'google' row (see
// ManageSubscriptionScreen.tsx / SubscriptionPlansScreen.tsx).
export async function showManageSubscriptions(): Promise<boolean> {
  const Purchases = loadPurchases();
  if (!Purchases) return false;
  try {
    await Purchases.showManageSubscriptions();
    return true;
  } catch {
    return false;
  }
}
