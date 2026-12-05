"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export interface DealTab {
  key: string;
  label: string;
  /** A small figure beside the label (lenders sent, files on the deal). */
  count?: number;
  /** Something on this tab needs a person. */
  attention?: boolean;
}

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * The deal page's sections as tabs. Every section stays in the page (forms and #anchors keep
 * working); the tab only decides which group shows. A link to an #anchor opens the tab that
 * holds it, and the tab you were on is remembered per deal across reloads and form posts.
 */
export function DealTabs({
  dealId,
  tabs,
  children,
}: {
  dealId: string;
  tabs: DealTab[];
  children: ReactNode;
}) {
  const [active, setActive] = useState(tabs[0]!.key);
  const panels = useRef<HTMLDivElement>(null);
  const storeKey = `deal-tab:${dealId}`;

  const tabOfHash = useCallback((): string | null => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (!id) return null;
    const el = document.getElementById(id);
    const tab = el?.closest<HTMLElement>("[data-tab]")?.dataset.tab;
    return tab && panels.current?.contains(el ?? null) ? tab : null;
  }, []);

  // Before the first paint: the anchor's tab, else the tab this deal was left on.
  useIsoLayoutEffect(() => {
    const fromHash = tabOfHash();
    let stored: string | null = null;
    try {
      stored = window.sessionStorage.getItem(storeKey);
    } catch {
      // Storage is blocked: the first tab is fine.
    }
    const want = fromHash ?? stored;
    if (want && tabs.some((t) => t.key === want)) setActive(want);
  }, []);

  useEffect(() => {
    const onHash = () => {
      const tab = tabOfHash();
      if (!tab) return;
      setActive(tab);
      // The target was hidden when the browser tried to scroll to it.
      requestAnimationFrame(() =>
        document
          .getElementById(decodeURIComponent(window.location.hash.slice(1)))
          ?.scrollIntoView({ block: "start" }),
      );
    };
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [tabOfHash]);

  const pick = (key: string) => {
    setActive(key);
    try {
      window.sessionStorage.setItem(storeKey, key);
    } catch {
      // Not remembered; nothing else changes.
    }
    // An old #anchor must not pull the page back to another tab on the next reload.
    if (window.location.hash)
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const i = tabs.findIndex((t) => t.key === active);
    const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
    pick(next.key);
    e.currentTarget.querySelector<HTMLElement>(`[data-key="${next.key}"]`)?.focus();
    e.preventDefault();
  };

  return (
    <>
      <div className="deal-tabs" role="tablist" aria-label="Deal sections" onKeyDown={onKeyDown}>
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            data-key={t.key}
            aria-selected={active === t.key}
            tabIndex={active === t.key ? 0 : -1}
            onClick={() => pick(t.key)}
          >
            {t.label}
            {t.count ? <span className="count">{t.count}</span> : null}
            {t.attention ? <span className="dot" aria-label="needs attention" /> : null}
          </button>
        ))}
      </div>
      <div className="deal-panels" data-active={active} ref={panels}>
        {children}
      </div>
    </>
  );
}
