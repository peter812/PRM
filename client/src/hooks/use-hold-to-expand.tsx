import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const HOLD_MS = 300;
const EXPAND_MS = 250;

type Rect = { top: number; left: number; width: number; height: number };
const rectOf = (el: Element): Rect => {
  const r = el.getBoundingClientRect();
  return { top: r.top, left: r.left, width: r.width, height: r.height };
};

/**
 * Press and hold a photo to see it full screen: after HOLD_MS it grows from its place in the card to
 * fill the window, and shrinks back on release. Holds that start on a button, or that move (a scroll
 * or swipe), don't count. Videos are left alone so their controls keep working.
 */
export function useHoldToExpand(box: React.RefObject<HTMLDivElement>, src: string | undefined) {
  const [shown, setShown] = useState<{ from: Rect; open: boolean } | null>(null);
  const timer = useRef<number>();
  const openTimer = useRef<number>();
  const closeTimer = useRef<number>();
  const start = useRef<{ x: number; y: number } | null>(null);
  const held = useRef(false);

  const cancel = () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
    start.current = null;
  };
  const release = () => {
    cancel();
    if (!held.current) return;
    held.current = false;
    // Shrink back to wherever the photo is now (the page may have scrolled), then unmount.
    const img = box.current?.querySelector("img");
    setShown((s) => s && { from: img ? rectOf(img) : s.from, open: false });
    closeTimer.current = window.setTimeout(() => setShown(null), EXPAND_MS);
  };

  // Release can happen anywhere once the overlay covers the card.
  useEffect(() => {
    if (!shown?.open) return;
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, [shown?.open]);
  useEffect(() => () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
  }, []);

  const handlers = {
    onPointerDown: (e: React.PointerEvent) => {
      if (!src || e.button !== 0 || (e.target as Element).closest("button, a, [data-testid=panel-faces]")) return;
      start.current = { x: e.clientX, y: e.clientY };
      timer.current = window.setTimeout(() => {
        const img = box.current?.querySelector("img");
        if (!img) return;
        held.current = true;
        setShown({ from: rectOf(img), open: false });
        // Once the overlay has painted at the photo's rect, transition it to the full window.
        openTimer.current = window.setTimeout(() => setShown((s) => s && { ...s, open: true }), 20);
      }, HOLD_MS);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) cancel();
    },
    onPointerUp: release,
    onPointerLeave: () => !held.current && cancel(),
    onPointerCancel: release,
    // Swallow the click (face boxes) and the long-press menu that end a hold.
    onClickCapture: (e: React.MouseEvent) => {
      if (shown) e.stopPropagation();
    },
    onContextMenu: (e: React.MouseEvent) => {
      if (src) e.preventDefault();
    },
  };

  const overlay =
    shown && src
      ? createPortal(
          <div className="fixed inset-0 z-[100] select-none" data-testid="fullscreen-image">
            <div
              className="absolute inset-0 bg-black transition-opacity ease-out"
              style={{ opacity: shown.open ? 0.95 : 0, transitionDuration: `${EXPAND_MS}ms` }}
            />
            <img
              src={src}
              alt=""
              draggable={false}
              className="absolute object-contain transition-all ease-out"
              style={{
                transitionDuration: `${EXPAND_MS}ms`,
                ...(shown.open ? { top: 0, left: 0, width: "100vw", height: "100dvh" } : shown.from),
              }}
            />
          </div>,
          document.body,
        )
      : null;

  return { handlers, overlay };
}
