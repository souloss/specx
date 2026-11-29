/* Adapted from Apache-2.0-licensed upstream code; see THIRD_PARTY_NOTICES.md. */
import { ref, type Ref } from "vue";

export type ToastAction = { label: string; onClick: () => void };
export type ToastVariant = "default" | "success" | "error" | "info";
export type ToastItem = { id: number; message: string; variant: ToastVariant; action?: ToastAction };
export type ToastOptions = { variant?: ToastVariant; duration?: number; action?: ToastAction };

const DEFAULT_DURATION: Record<ToastVariant, number> = { default: 2500, success: 2500, info: 3000, error: 5000 };
/** How many notifications stack at once; older ones are dropped first. */
const MAX_VISIBLE_TOASTS = 4;

type ToastState = {
  items: Ref<ToastItem[]>;
  timers: Map<number, number>;
};

declare global {
  var __SPECX_TOAST_STATE__: ToastState | undefined;
}

const toastState =
  globalThis.__SPECX_TOAST_STATE__ ??
  (globalThis.__SPECX_TOAST_STATE__ = {
    items: ref<ToastItem[]>([]),
    timers: new Map<number, number>(),
  });

let toastSequence = 1;

export function useToast() {
  function dismissToast(id: number) {
    const timer = toastState.timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      toastState.timers.delete(id);
    }
    toastState.items.value = toastState.items.value.filter((item) => item.id !== id);
  }

  /** Queues a notification. Accepts a legacy (duration, action) signature too. */
  function toast(message: string, options?: number | ToastOptions, action?: ToastAction) {
    const normalized: ToastOptions = typeof options === "number" ? { duration: options, action } : (options ?? {});
    const item: ToastItem = {
      id: toastSequence++,
      message,
      variant: normalized.variant ?? "default",
      action: normalized.action,
    };
    const items = [...toastState.items.value, item];
    // Cap the stack: drop the oldest entry when overflowing.
    toastState.items.value = items.slice(Math.max(0, items.length - MAX_VISIBLE_TOASTS));
    const duration = normalized.duration ?? DEFAULT_DURATION[item.variant];
    const timer = window.setTimeout(() => dismissToast(item.id), duration);
    toastState.timers.set(item.id, timer);
  }

  return { items: toastState.items, toast, dismissToast };
}
