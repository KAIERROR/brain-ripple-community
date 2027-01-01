import { useCallback, useEffect, useRef } from 'react';
import type { RefObject } from 'react';

/** At its end, within the pixel that a zoomed page rounds away. */
const atEnd = (list: HTMLElement) => list.scrollHeight - list.scrollTop - list.clientHeight <= 1;

/** A list goes along with what is added at its end until the reader goes up, and again once they are back at the end. */
export function followEnd(list: HTMLElement) {
  let following = true;
  let top = list.scrollTop;
  let height = list.clientHeight;
  const goToEnd = () => { list.scrollTo({ top: list.scrollHeight }); top = list.scrollTop; };
  /** Where the reader is now. The browser tells about a scroll a moment later; words that arrive before that look too. */
  const look = () => {
    if (atEnd(list)) following = true;
    // A long answer or a late picture also takes the end out of view, without the reader going anywhere.
    else if (list.scrollTop < top) following = false;
    top = list.scrollTop;
  };
  const follow = () => { look(); if (following) goToEnd(); };
  // When the message box grows, the list gets lower: the last line in view stays in view, not the first.
  const onResize = () => {
    if (list.clientHeight === 0) return; // not on screen
    const lost = height - list.clientHeight;
    height = list.clientHeight;
    look();
    if (following) goToEnd();
    else list.scrollTop += lost;
  };
  list.addEventListener('scroll', look);
  const sizes = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(onResize);
  sizes?.observe(list);
  return {
    follow,
    /** The reader sends something themselves: to the end, wherever they were. */
    toEnd: () => { following = true; goToEnd(); },
    stop: () => { list.removeEventListener('scroll', look); sizes?.disconnect(); },
  };
}

/** `followEnd` for the list of an open conversation. Call `follow` when something was added. */
export function useFollowEnd(list: RefObject<HTMLElement | null>) {
  const current = useRef<ReturnType<typeof followEnd>>(undefined);
  useEffect(() => {
    if (!list.current) return undefined;
    const started = followEnd(list.current);
    current.current = started;
    return () => { started.stop(); };
  }, [list]);
  const follow = useCallback(() => { current.current?.follow(); }, []);
  const toEnd = useCallback(() => { current.current?.toEnd(); }, []);
  return { follow, toEnd };
}

