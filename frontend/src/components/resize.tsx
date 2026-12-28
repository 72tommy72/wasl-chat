'use client';

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { cx } from './ui';

/** A column width the user can drag; it is remembered in this browser. */
export function useColumnWidth(key: string, initial: number, min: number, max: number) {
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(`wasl.width.${key}`));
      if (saved >= min && saved <= max) setWidth(saved);
    } catch { /* storage unavailable */ }
  }, [key, min, max]);
  const set = useCallback((next: number) => {
    const clamped = Math.min(max, Math.max(min, Math.round(next)));
    setWidth(clamped);
    try { localStorage.setItem(`wasl.width.${key}`, String(clamped)); } catch { /* ignore */ }
  }, [key, min, max]);
  return { width, set, reset: () => set(initial) };
}

/**
 * The draggable edge of a column. `edge` is the side of the column the handle sits on:
 * dragging towards the column's inside makes it narrower.
 */
export function ResizeHandle({ edge, width, onChange, onReset, label, className }: {
  edge: 'left' | 'right'; width: number; onChange: (width: number) => void; onReset: () => void; label: string; className?: string;
}) {
  const start = useRef<{ x: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const sign = edge === 'right' ? 1 : -1;
  const down = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    start.current = { x: event.clientX, width };
    setDragging(true);
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    if (start.current) onChange(start.current.width + sign * (event.clientX - start.current.x));
  };
  const up = () => { start.current = null; setDragging(false); };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') onChange(width - sign * 16);
    else if (event.key === 'ArrowRight') onChange(width + sign * 16);
    else return;
    event.preventDefault();
  };
  return (
    <div
      role="separator" aria-orientation="vertical" aria-label={label} aria-valuenow={width} tabIndex={0}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onDoubleClick={onReset} onKeyDown={key}
      className={cx('hidden md:block absolute top-0 bottom-0 w-2 z-30 cursor-col-resize touch-none group focus:outline-none', edge === 'right' ? '-right-1' : '-left-1', className)}
    >
      <span className={cx('absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 transition-colors group-hover:bg-primary-container/60 group-focus-visible:bg-primary-container', dragging && 'bg-primary-container')} />
      {dragging && <span className="fixed inset-0 cursor-col-resize" />}
    </div>
  );
}
