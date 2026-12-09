import { useLayoutEffect, useRef, useState } from "react";

const SLIDE_MS = 300;
type Rect = { top: number; left: number; width: number; height: number };

/**
 * Carousel slide change: a copy of the old slide slides out one way while the new one slides in
 * from the other, and the frame eases between slides of different shapes. Put `boxRef` on the
 * clipping frame, `slideRef` on the wrapper around the shown slide, render `leavingSlide` inside
 * the frame, and call `slideOut` just before changing the slide index.
 */
export function useSlideTransition() {
  const boxRef = useRef<HTMLDivElement>(null);
  const slideRef = useRef<HTMLDivElement>(null);
  const [leaving, setLeaving] = useState<{ src: string; isVideo: boolean; rect: Rect; dir: 1 | -1; boxHeight: number } | null>(null);

  /** Snapshot the shown slide (its photo, or a black frame for a video with no cover) to slide out. */
  const slideOut = (dir: 1 | -1, coverSrc: string | undefined) => {
    const box = boxRef.current;
    const el = slideRef.current?.querySelector("img, video");
    if (!box || !el || leaving) return;
    const b = box.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    setLeaving({
      src: coverSrc ?? "",
      isVideo: !coverSrc,
      rect: { top: r.top - b.top, left: r.left - b.left, width: r.width, height: r.height },
      dir,
      boxHeight: b.height,
    });
  };

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!leaving || !box) return;
    const w = box.clientWidth;
    const opts = { duration: SLIDE_MS, easing: "cubic-bezier(0.25, 0.8, 0.25, 1)" };
    slideRef.current?.animate([{ transform: `translateX(${leaving.dir * w}px)` }, { transform: "translateX(0)" }], opts);
    const out = box.querySelector<HTMLElement>("[data-leaving-slide]")?.animate(
      [{ transform: "translateX(0)" }, { transform: `translateX(${-leaving.dir * w}px)` }],
      opts,
    );
    const newHeight = box.getBoundingClientRect().height;
    if (Math.abs(newHeight - leaving.boxHeight) > 1) {
      box.animate([{ height: `${leaving.boxHeight}px` }, { height: `${newHeight}px` }], opts);
    }
    // Clear on finish, or after the duration in case the animation was cancelled.
    const done = () => setLeaving(null);
    if (!out) return done();
    out.onfinish = done;
    const fallback = window.setTimeout(done, SLIDE_MS + 150);
    return () => window.clearTimeout(fallback);
  }, [leaving]);

  const leavingSlide = leaving && (
    <div data-leaving-slide className="pointer-events-none absolute" style={leaving.rect} aria-hidden>
      {leaving.isVideo ? (
        <div className="h-full w-full bg-black" />
      ) : (
        <img src={leaving.src} alt="" draggable={false} className="block h-full w-full object-contain" />
      )}
    </div>
  );

  return { boxRef, slideRef, slideOut, leavingSlide };
}
