import Constants from 'expo-constants';
import { Platform } from 'react-native';
import type { CustomerInfo, PurchasesOfferings, PurchasesPackage } from 'react-native-purchases';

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

// Promo codes in the app are the stores' own codes, not the website's coupon codes: Apple and
// Google set the price of an in-app subscription, and their rules don't allow an app's own codes
// to discount or unlock it. Staff create them in App Store Connect (offer codes) and Google Play
// Console (promo codes), each tied to a store product that the admin console maps to a plan, so a
// redeemed code reaches our backend through the same RevenueCat webhook as any purchase.

// iOS only: Apple's own "redeem an offer code" sheet. Resolves once the sheet is up, not when a
// code is redeemed; a redemption arrives later as a purchase, which RevenueCat reports through
// onCustomerInfoUpdate below. False when the sheet couldn't be shown (not iOS, IAP not configured
// on this install, StoreKit refused).
export async function presentOfferCodeSheet(): Promise<boolean> {
  if (Platform.OS !== 'ios') return false;
  const Purchases = loadPurchases();
  if (!Purchases) return false;
  try {
    await Purchases.presentCodeRedemptionSheet();
    return true;
  } catch {
    return false;
  }
}

// Whether the store says this reader has a live subscription right now.
function hasActiveStoreSubscription(info: CustomerInfo | null | undefined): boolean {
  if (!info) return false;
  return info.activeSubscriptions.length > 0 || Object.keys(info.entitlements.active).length > 0;
}

// Calls `listener` whenever RevenueCat's view of this reader changes (a redeemed offer code, a
// renewal), saying whether the store now shows a live subscription. Returns the function that
// stops listening; a no-op when IAP isn't available.
export function onCustomerInfoUpdate(listener: (hasActiveSubscription: boolean) => void): () => void {
  const Purchases = loadPurchases();
  if (!Purchases) return () => undefined;
  const wrapped = (info: CustomerInfo) => listener(hasActiveStoreSubscription(info));
  try {
    Purchases.addCustomerInfoUpdateListener(wrapped);
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      Purchases.removeCustomerInfoUpdateListener(wrapped);
    } catch {
      // already gone
    }
  };
}

// Android: Google Play promo codes are redeemed in the Play Store, not in the app. This is
// Google's own redeem page (optionally with the code already filled in).
export function googlePlayRedeemUrl(code?: string): string {
  const trimmed = code?.trim();
  return trimmed ? `https://play.google.com/redeem?code=${encodeURIComponent(trimmed)}` : 'https://play.google.com/redeem';
}

// restorePurchases(), but also saying whether the store shows a live subscription afterwards
// (null when the restore itself failed). Used after a Google Play promo code: a reader who came
// back without redeeming anything shouldn't wait for a subscription that isn't coming.
export async function restoreAndCheck(): Promise<boolean | null> {
  const Purchases = loadPurchases();
  if (!Purchases) return null;
  try {
    return hasActiveStoreSubscription(await Purchases.restorePurchases());
  } catch {
    return null;
  }
}

