import { getMe } from './api/auth';
import type { MeResponse } from './api/types';

// A store purchase/restore resolves on-device almost instantly, but our backend only learns
// about it once RevenueCat's webhook reaches it — a gap of a few seconds, occasionally longer.
// Without this, a reader who just paid would see the screen fall right back to "Subscribe"
// (refreshSession() racing the webhook), which reads as a failed purchase. Polls GET /me briefly
// instead, so the UI only gives up once there's actually nothing to find.
export async function waitForActiveSubscription(setAuthUser: (u: MeResponse) => void): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    const me = await getMe().catch(() => null);
    if (me?.subscription?.status === 'active') {
      setAuthUser(me);
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return false;
}
