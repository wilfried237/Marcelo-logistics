"use client";

import { createContext, useCallback, useContext, useMemo, useState, useSyncExternalStore } from "react";
import {
  CONSENT_COOKIE,
  consentCookieString,
  cookiesToRemove,
  hasConsent,
  newConsent,
  parseConsent,
  type ConsentCategory,
  type ConsentChoices,
  type ConsentState,
} from "@/lib/consent/consent";

interface ConsentContextValue {
  /** undefined until the browser has read the cookie; null when no choice was made. */
  consent: ConsentState | null | undefined;
  save: (choices: ConsentChoices) => void;
  preferencesOpen: boolean;
  openPreferences: () => void;
  setPreferencesOpen: (open: boolean) => void;
}

const ConsentContext = createContext<ConsentContextValue | null>(null);

function deleteCookie(name: string) {
  // Covers cookies set on this host and on the parent domain (e.g. by a future tool).
  const host = window.location.hostname;
  for (const domain of ["", `; Domain=${host}`, `; Domain=.${host.replace(/^www\./, "")}`]) {
    document.cookie = `${name}=; Path=/; Max-Age=0${domain}`;
  }
}

const noSubscription = () => () => {};
const readConsentCookie = () => document.cookie.split("; ").find((c) => c.startsWith(`${CONSENT_COOKIE}=`))?.slice(CONSENT_COOKIE.length + 1) ?? "";
const notReadYet = () => undefined;

/**
 * Holds the visitor's choice. The cookie is read in the browser, not on the
 * server, so public pages can be static. Until it is read the choice is
 * undefined and no banner shows, so a returning visitor never sees it flash.
 */
export function ConsentProvider({ children }: { children: React.ReactNode }) {
  const cookie = useSyncExternalStore<string | undefined>(noSubscription, readConsentCookie, notReadYet);
  const [saved, setSaved] = useState<ConsentState | null>(null);
  const stored = useMemo(() => (cookie === undefined ? undefined : parseConsent(cookie)), [cookie]);
  const consent = saved ?? stored;
  const [preferencesOpen, setPreferencesOpen] = useState(false);

  const save = useCallback((choices: ConsentChoices) => {
    const state = newConsent(choices);
    document.cookie = consentCookieString(state, window.location.protocol === "https:");
    // Withdrawal is as effective as refusal: cookies of refused categories are removed now,
    // and <ConsentGate> unmounts anything that depended on them.
    for (const name of cookiesToRemove(choices)) deleteCookie(name);
    setSaved(state);
    setPreferencesOpen(false);
    window.dispatchEvent(new CustomEvent("ml:consent-change", { detail: { choices } }));
  }, []);

  const value = useMemo<ConsentContextValue>(
    () => ({ consent, save, preferencesOpen, openPreferences: () => setPreferencesOpen(true), setPreferencesOpen }),
    [consent, save, preferencesOpen],
  );
  return <ConsentContext.Provider value={value}>{children}</ConsentContext.Provider>;
}

export function useConsent(): ConsentContextValue {
  const value = useContext(ConsentContext);
  if (!value) throw new Error("useConsent must be used inside <ConsentProvider>");
  return value;
}

/** Renders its children (e.g. a future analytics script) only after the visitor accepted that category. */
export function ConsentGate({ category, children }: { category: ConsentCategory; children: React.ReactNode }) {
  const { consent } = useConsent();
  return hasConsent(consent, category) ? <>{children}</> : null;
}
