import {
  createContext,
  useContext,
  useMemo,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";

interface HeaderActionsContextValue {
  slot: HTMLElement | null;
  setSlot: (el: HTMLElement | null) => void;
}

const HeaderActionsContext = createContext<HeaderActionsContextValue | null>(null);

/** Provides a ref-backed header slot element for pages to portal contextual actions into. */
export function HeaderActionsProvider({ children }: { children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const value = useMemo(() => ({ slot, setSlot }), [slot]);

  return (
    <HeaderActionsContext.Provider value={value}>{children}</HeaderActionsContext.Provider>
  );
}

/** Renders the header contextual-actions target container and registers it in HeaderActionsContext. */
export function HeaderActionsSlot({
  className,
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, "id">) {
  const ctx = useContext(HeaderActionsContext);

  return (
    <div
      ref={ctx?.setSlot}
      id="header-contextual-actions"
      className={cn("flex items-center gap-1", className)}
      {...props}
    />
  );
}

/** Returns the mounted header contextual-actions element, or null if not yet mounted. */
export function useHeaderActionsSlot(): HTMLElement | null {
  return useContext(HeaderActionsContext)?.slot ?? null;
}
