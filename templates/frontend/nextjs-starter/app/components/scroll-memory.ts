"use client";

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Reloading and going back return to the same place even if the data arrives later: the browser
 * tries only while the section is still short. A click opens its section at the top.
 * The position lives in each history entry. ``paused`` while the content is not the entry's own.
 */
export function useScrollMemory(content: RefObject<HTMLElement | null>, pathname: string, paused: boolean) {
  // Where to return, until the visitor takes over.
  const target = useRef<number | null>(null);

  useLayoutEffect(() => {
    const recall = () => { target.current = window.history.state?.scrollY ?? null; };
    const release = () => { target.current = null; };
    recall();
    // The content grows as its data arrives.
    const observer = new ResizeObserver(() => { if (target.current !== null) window.scrollTo(0, target.current); });
    if (content.current) observer.observe(content.current);
    const gestures = ["wheel", "touchstart", "pointerdown", "keydown"];
    window.addEventListener("popstate", recall);
    for (const name of gestures) window.addEventListener(name, release, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener("popstate", recall);
      for (const name of gestures) window.removeEventListener(name, release);
    };
  }, [content]);

  useLayoutEffect(() => {
    if (target.current !== null) window.scrollTo(0, target.current);
    else if (!window.location.hash) window.scrollTo(0, 0);
  }, [pathname]);

  useEffect(() => {
    if (paused) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => clearTimeout(timer);
    const save = () => { if (target.current === null) window.history.replaceState({ ...window.history.state, scrollY: Math.round(window.scrollY) }, ""); };
    const onScroll = () => { cancel(); timer = setTimeout(save, 100); };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("popstate", cancel);
    return () => { cancel(); window.removeEventListener("scroll", onScroll); window.removeEventListener("popstate", cancel); };
  }, [paused, pathname]);
}
