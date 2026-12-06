import { getGlobalBroadcastChannel } from "better-auth/client";

/** Signing in elsewhere broadcasts the new account through this storage key. */
export const SIGNED_IN_USER_KEY = "rakazo.signedInUser";

/** Ends the page's call when another tab signs out or uses a different account. */
export function createCallIdentity(dropCall: () => void) {
  let userId: string | null | undefined;
  let watchingOtherTabs = false;
  let leaving = false;
  let changed = false;

  function reloadForNewSession() {
    dropCall();
    // A sign-out still waiting to send must not send with the new session's cookie.
    changed = true;
    if (leaving) return;
    leaving = true;
    window.location.reload();
  }

  function watchOtherTabs() {
    if (watchingOtherTabs) return;
    watchingOtherTabs = true;
    getGlobalBroadcastChannel().subscribe((message) => {
      if (message.data?.trigger === "signout" && typeof userId === "string") reloadForNewSession();
    });
    window.addEventListener("storage", (event) => {
      if (
        event.key === SIGNED_IN_USER_KEY &&
        typeof userId === "string" &&
        event.newValue !== userId
      )
        reloadForNewSession();
    });
  }

  return {
    sessionChangedUnderPage: () => changed,
    isLeavingSession: () => leaving,
    beginLeavingSession() {
      leaving = true;
    },
    syncCallIdentity(next: string | null) {
      const previous = userId;
      if (previous === next) return;
      userId = next;
      publishSignedInUser(next);
      if (typeof previous === "string") reloadForNewSession();
      else if (next !== null) watchOtherTabs();
    },
    forgetSignedInUser() {
      userId = null;
      publishSignedInUser(null);
    },
  };
}

function publishSignedInUser(userId: string | null) {
  try {
    if (userId === null) localStorage.removeItem(SIGNED_IN_USER_KEY);
    else localStorage.setItem(SIGNED_IN_USER_KEY, userId);
  } catch {
    // No storage (private mode, tests): other tabs still see sign-outs from Better Auth.
  }
}
