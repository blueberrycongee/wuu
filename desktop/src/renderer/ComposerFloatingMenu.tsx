import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from "react";
import type {
  FloatingMenuAlign,
  FloatingMenuOwner,
  FloatingMenuPlacement
} from "./ComposerTypes";
import { MESSAGE_FLOW_FONT_SIZE_RANGE } from "../shared/protocol";
import { UILayerPortal } from "./ui/layers/UILayerHost";
import { isTouchWebShell } from "./ComposerFocus";
import { ComposerMobileSheet } from "./ComposerMobileSheet";

export function isInsideFloatingMenu(target: Node, owner: FloatingMenuOwner): boolean {
  const element = target instanceof Element ? target : target.parentElement;
  return Boolean(element?.closest('[data-floating-menu-owner="' + owner + '"]'));
}

// Composer menus are drawn for the default UI size and widen with larger UI
// text so their labels keep the same room. The floating layer positions a menu
// from this number, so it is resolved here rather than in CSS.
export function composerMenuWidth(base: number): number {
  const uiSize = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--font-ui"));
  const defaultSize = MESSAGE_FLOW_FONT_SIZE_RANGE.default;
  return uiSize > defaultSize ? Math.round((base * uiSize) / defaultSize) : base;
}

const MENU_FOCUS_TARGETS = "input:not(:disabled), button:not(:disabled)";

/**
 * Moves focus into a click-open menu once the floating layer has revealed it
 * (a hidden layer cannot take focus): to its search field, else its checked
 * row, else the row marked data-menu-autofocus, else its first row, or its last
 * row when ArrowUp opened it. Pass a new pageKey when the menu swaps pages.
 * Touch shells keep focus where it is so a phone keyboard does not open.
 */
export function useFloatingMenuFocus(
  menuRef: RefObject<HTMLElement | null>,
  pageKey = "",
  enabled = true,
  fromEnd = false,
): void {
  useEffect(() => {
    if (!enabled || isTouchWebShell()) return undefined;
    const frame = requestAnimationFrame(() => {
      const menu = menuRef.current;
      const rows = Array.from(menu?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? []);
      const target = menu?.querySelector<HTMLElement>("input:not([type='range'])")
        ?? menu?.querySelector<HTMLElement>("[aria-checked='true']:not(:disabled)")
        ?? menu?.querySelector<HTMLElement>("[data-menu-autofocus]:not(:disabled)")
        ?? (fromEnd ? rows.at(-1) : rows[0]);
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [enabled, fromEnd, pageKey, menuRef]);
}

/**
 * ArrowUp and ArrowDown, Home and End move between a menu's fields and enabled
 * rows, wrapping at the ends. A slider is one more row: it keeps Left, Right,
 * Home and End for its own steps, as a search field keeps Home and End for its
 * caret. Returns whether focus moved.
 */
export function moveFloatingMenuFocus(event: ReactKeyboardEvent<HTMLElement>): boolean {
  const { key } = event;
  if (key !== "ArrowDown" && key !== "ArrowUp" && key !== "Home" && key !== "End") return false;
  const target = event.target as HTMLElement;
  if (target instanceof HTMLInputElement && (key === "Home" || key === "End")) return false;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(MENU_FOCUS_TARGETS));
  if (items.length === 0) return false;
  event.preventDefault();
  const index = items.indexOf(target);
  const next = key === "Home" ? 0
    : key === "End" ? items.length - 1
    : index < 0 ? (key === "ArrowDown" ? 0 : items.length - 1)
    : (index + (key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[next]?.focus();
  return true;
}

/**
 * The keyboard contract of the composer's click-open menus: arrow movement,
 * Escape closes and returns focus to the trigger, and Tab closes and carries
 * on from the trigger rather than from the portal at the end of the document.
 */
export function handleFloatingMenuKeyDown(
  event: ReactKeyboardEvent<HTMLElement>,
  close: () => void,
  trigger: HTMLElement | null | undefined,
): void {
  if (moveFloatingMenuFocus(event)) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    trigger?.focus();
    close();
  } else if (event.key === "Tab") {
    trigger?.focus();
    close();
  }
}

/**
 * ArrowDown and ArrowUp on a closed menu's trigger open it: "start" focuses the
 * first row, "end" the last. Returns undefined for any other key.
 */
export function menuOpeningKey(event: ReactKeyboardEvent<HTMLElement>): "start" | "end" | undefined {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return undefined;
  event.preventDefault();
  return event.key === "ArrowUp" ? "end" : "start";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

// Software keyboards change VisualViewport without resizing the layout
// viewport. Composer menus are position:fixed against that layout box, so
// placement and available height have to follow the visible rectangle or a
// card opened above the dock input can sit over the greeting while the
// keyboard is up, then stay there after the keyboard dismisses.
function visibleViewport(): { left: number; top: number; width: number; height: number } {
  const viewport = window.visualViewport;
  if (viewport && viewport.width > 0 && viewport.height > 0) {
    return {
      left: viewport.offsetLeft,
      top: viewport.offsetTop,
      width: viewport.width,
      height: viewport.height,
    };
  }
  return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

// Initial flip-threshold estimate used before the panel has been measured.
// Matches the panel's CSS max-height fallback so the first flip decision is
// a conservative "assume the worst case" guess; a follow-up measurement in
// rAF refines the decision with the real panel height. Without this seed,
// a panel below the threshold could be flipped unnecessarily on first
// render and then unflipped on second — a visible flicker.
const PANEL_HEIGHT_ESTIMATE = 320;

export function FloatingMenuPortal({
  anchorRef,
  owner,
  layer = "menu",
  placement,
  align,
  offset = 8,
  crossAxisOffset = 0,
  width,
  matchAnchorWidth = false,
  boundarySelector,
  // When true, flip to the opposite side of the trigger if the
  // requested placement doesn't have room. Use this for dropdowns
  // whose content height is uncertain (model pickers, tag pickers)
  // and which may sit near a viewport edge inside a modal — without
  // flipping, the panel overflows the viewport bottom and the
  // tail of the list is hidden behind the next layer / window
  // chrome. Defaults to false so existing callers keep their
  // explicit placement.
  flip = false,
  mobileSheet,
  dismissOnWindowBlur = true,
  onDismiss,
  children
}: {
  anchorRef: RefObject<HTMLElement | null>;
  owner: FloatingMenuOwner;
  /** Read-only hover hints do not claim menu keyboard priority. */
  layer?: "menu" | "tooltip";
  placement: FloatingMenuPlacement;
  align: FloatingMenuAlign;
  offset?: number;
  crossAxisOffset?: number;
  width: number;
  matchAnchorWidth?: boolean;
  /** Keep annotation previews inside their owning reading/composer column. */
  boundarySelector?: string;
  flip?: boolean;
  mobileSheet?: { label: string; onClose: () => void };
  /** Dismiss on an outside press or window blur without moving focus. */
  onDismiss?: () => void;
  dismissOnWindowBlur?: boolean;
  children: ReactNode;
}): JSX.Element | null {
  const [resolvedPlacement, setResolvedPlacement] =
    useState<FloatingMenuPlacement>(placement);
  const [style, setStyle] = useState<CSSProperties>({
    position: "fixed",
    visibility: "hidden"
  });
  // Real panel height once the panel has mounted and rendered. Until then
  // we use PANEL_HEIGHT_ESTIMATE. Stored in state (not a ref) so that the
  // first measurement triggers a fresh useLayoutEffect → re-position with
  // the corrected height.
  const [measuredPanelHeight, setMeasuredPanelHeight] = useState<
    number | null
  >(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const useSheet = Boolean(mobileSheet && isTouchWebShell());
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const dismissible = Boolean(onDismiss);

  useEffect(() => {
    // The modal sheet owns its backdrop and native dialog dismissal.
    if (!dismissible || useSheet) return;
    const outside = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && !anchorRef.current?.contains(target) && !layerRef.current?.contains(target)) {
        dismissRef.current?.();
      }
    };
    const blur = (): void => { dismissRef.current?.(); };
    // Other portals and drag handles stop bubbling; dismissal must see the
    // press before that, while preserving clicks inside this menu and trigger.
    document.addEventListener("pointerdown", outside, true);
    if (dismissOnWindowBlur) window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", blur);
    };
  }, [anchorRef, dismissible, dismissOnWindowBlur, useSheet]);

  useLayoutEffect(() => {
    if (useSheet) return;
    function updatePosition(): void {
      const anchor = anchorRef.current;
      if (!anchor) {
        return;
      }
      const viewportMargin = 8;
      const visible = visibleViewport();
      const rect = anchor.getBoundingClientRect();
      const boundary = boundarySelector ? anchor.closest(boundarySelector)?.getBoundingClientRect() : undefined;
      const minLeft = Math.max(visible.left + viewportMargin, boundary?.left ?? -Infinity);
      const right = Math.min(visible.left + visible.width - viewportMargin, boundary?.right ?? Infinity);
      const menuWidth = Math.min(matchAnchorWidth && rect.width > 0 ? rect.width : width, Math.max(0, right - minLeft));
      const baseLeft = align === "right" ? rect.right - menuWidth
        : align === "center" ? rect.left + (rect.width - menuWidth) / 2
        : rect.left;
      const maxLeft = Math.max(minLeft, right - menuWidth);
      const left = clamp(baseLeft + crossAxisOffset, minLeft, maxLeft);

      // Auto-flip: if the requested side has less than the panel's actual
      // height free AND the opposite side has more room, prefer the
      // opposite side. Before the panel has been measured we fall back to
      // PANEL_HEIGHT_ESTIMATE (matches the panel's CSS max-height cap).
      const flipThreshold = measuredPanelHeight ?? PANEL_HEIGHT_ESTIMATE;
      let actualPlacement: FloatingMenuPlacement = placement;
      if (flip && (placement === "above" || placement === "below")) {
        const spaceBelow = visible.top + visible.height - rect.bottom - offset;
        const spaceAbove = rect.top - visible.top - offset;
        if (
          placement === "below" &&
          spaceBelow < flipThreshold &&
          spaceAbove > spaceBelow
        ) {
          actualPlacement = "above";
        } else if (
          placement === "above" &&
          spaceAbove < flipThreshold &&
          spaceBelow > spaceAbove
        ) {
          actualPlacement = "below";
        }
      }
      if (actualPlacement !== resolvedPlacement) {
        setResolvedPlacement(actualPlacement);
      }

      const nextStyle: CSSProperties = {
        left,
        position: "fixed",
        visibility: "visible",
        // Sit above any modal overlay the floating menu might be opened
        // from. The new-participant dialog (and the shared sidebar-name
        // dialog + conversation-search dialog it reuses) is portaled to
        // body at z-index: 200, so a SelectMenu dropdown portaled from
        // inside that dialog needs to be > 200 to remain visible. 220
        // clears the modal band while staying below anything an app
        // surface might intentionally pin above.
        zIndex: 220,
      };
      if (matchAnchorWidth || boundarySelector) {
        nextStyle.width = menuWidth;
      }

      // Constrain max-height to the available viewport room on the
      // chosen side. Panels consume the shared available-height variable
      // and scroll internally instead of overflowing the viewport.
      // The select-menu-specific variable remains for compatibility with
      // older consumers while shared composer menus use the generic one.
      let availableHeight: number;
      const visibleBottom = visible.top + visible.height;
      if (actualPlacement === "above") {
        nextStyle.bottom = Math.max(
          window.innerHeight - visibleBottom + viewportMargin,
          window.innerHeight - rect.top + offset
        );
        availableHeight = Math.max(0, window.innerHeight - Number(nextStyle.bottom) - visible.top - viewportMargin);
      } else if (actualPlacement === "below") {
        nextStyle.top = clamp(rect.bottom + offset, visible.top + viewportMargin, visibleBottom - viewportMargin);
        availableHeight = Math.max(
          0,
          visibleBottom - Number(nextStyle.top) - viewportMargin
        );
      } else {
        // Side placement: the panel's vertical center tracks the anchor's
        // middle. Once the panel is measured, pull that center just far
        // enough off the edge to keep the whole panel inside the viewport.
        const halfPanel = (measuredPanelHeight ?? 0) / 2;
        const minCenter = visible.top + viewportMargin + halfPanel;
        const maxCenter = visibleBottom - viewportMargin - halfPanel;
        const center = rect.top + rect.height / 2;
        nextStyle.top = minCenter <= maxCenter
          ? clamp(center, minCenter, maxCenter)
          : clamp(center, visible.top + viewportMargin, visibleBottom - viewportMargin);
        nextStyle.transform = "translateY(-50%)";
        availableHeight = Math.max(
          0,
          Math.min(visible.height - 2 * viewportMargin, 420)
        );
      }
      // CSS custom property — React's CSSProperties type doesn't allow
      // arbitrary `--*` keys, so the cast is the standard escape hatch.
      const styleVariables = nextStyle as Record<string, string>;
      styleVariables["--floating-menu-available-width"] = `${menuWidth}px`;
      styleVariables["--floating-menu-available-height"] = `${availableHeight}px`;
      styleVariables["--select-menu-max-height"] = `${availableHeight}px`;

      setStyle((current) => Object.keys(nextStyle).length === Object.keys(current).length &&
        Object.entries(nextStyle).every(([key, value]) => current[key as keyof CSSProperties] === value)
        ? current : nextStyle);
    }

    function measurePanel(): void {
      const panel = layerRef.current?.firstElementChild as HTMLElement | null;
      if (!panel) {
        return;
      }
      const h = panel.offsetHeight;
      if (h > 0) {
        setMeasuredPanelHeight(h);
      }
    }

    updatePosition();

    // After the first paint, measure the real panel height and let
    // React re-run useLayoutEffect so the flip decision can be refined
    // against the actual box (not the 320px estimate). The rAF guarantees
    // the panel has been laid out at least once.
    const measurement = requestAnimationFrame(measurePanel);

    const viewport = window.visualViewport;
    let frame: number | undefined;
    const schedule = () => {
      frame ??= requestAnimationFrame(() => { frame = undefined; updatePosition(); });
    };
    // The web shell applies viewport height in rAF. Measure after that write,
    // and observe the containing layout so position changes need no new resize.
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    const panelObserver = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measurePanel);
    if (layerRef.current?.firstElementChild) panelObserver?.observe(layerRef.current.firstElementChild);
    for (let node = anchorRef.current; node; node = node.parentElement) observer?.observe(node);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    return () => {
      observer?.disconnect();
      panelObserver?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (measurement !== undefined) cancelAnimationFrame(measurement);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
    };
  }, [
    align,
    anchorRef,
    crossAxisOffset,
    boundarySelector,
    flip,
    matchAnchorWidth,
    measuredPanelHeight,
    offset,
    placement,
    resolvedPlacement,
    width,
    useSheet
  ]);

  if (useSheet && mobileSheet) return <ComposerMobileSheet anchorRef={anchorRef} owner={owner} {...mobileSheet}>{children}</ComposerMobileSheet>;

  return (
    <UILayerPortal layer={layer}>
      <div
        ref={layerRef}
        className={`floating-menu-layer floating-menu-${resolvedPlacement}`}
        data-wuu-component={layer}
        data-wuu-layer={layer}
        data-wuu-state="open"
        data-floating-menu-owner={owner}
        style={style}
        // The host app has a window-level pointerdown listener that closes
        // menus when a click is outside their trigger. Keep pointerdown
        // inside the floating layer so the button receives its click before
        // the host can unmount the menu.
        onPointerDown={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </UILayerPortal>
  );
}
