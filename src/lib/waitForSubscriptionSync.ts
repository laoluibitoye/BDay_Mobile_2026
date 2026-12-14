import { getMe } from './api/auth';
import type { MeResponse } from './api/types';

// A store purchase/restore resolves on-device almost instantly, but our backend only learns
// about it once RevenueCat's webhook reaches it — a gap of a few seconds, occasionally longer.
// Without this, a reader who just paid would see the screen fall right back to "Subscribe"
// (refreshSession() racing the webhook), which reads as a failed purchase. Polls GET /me briefly
// instead, so the UI only gives up once there's actually nothing to find.
//
// `targetPlan` matters for a plan switch specifically: the subscriber already has an `active`
// subscription on the OLD plan going into this call, so "any active subscription" would resolve
// true on the very first poll, before the webhook has actually applied the switch — reporting
// success while the screen still shows the old plan. Pass the plan being purchased so a switch
// only resolves once the backend reflects THAT plan; omit it for a first-time subscribe/restore,
// where there's no pre-existing active subscription to be confused with.
export async function waitForActiveSubscription(
  setAuthUser: (u: MeResponse) => void,
  targetPlan?: { id: string; name: string },
): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    const me = await getMe().catch(() => null);
    const sub = me?.subscription;
    const matchesTarget = !targetPlan || sub?.planId === targetPlan.id || sub?.planName === targetPlan.name;
    if (sub?.status === 'active' && matchesTarget) {
      setAuthUser(me!);
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return false;
}
