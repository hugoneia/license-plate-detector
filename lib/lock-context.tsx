import React, { createContext, useCallback, useContext, useMemo, useState, useEffect, ReactNode } from "react";
import { readLockEnabled, setLockEnabled as persistLockEnabled } from "@/lib/crypto";

interface LockContextType {
  isLocked: boolean;
  setIsLocked: (locked: boolean) => void;
  lockEnabled: boolean;
  lockStatusReady: boolean;
  setLockEnabled: (enabled: boolean) => Promise<void>;
  refreshLockStatus: () => Promise<void>;
}

const LockContext = createContext<LockContextType | undefined>(undefined);

export function LockProvider({ children }: { children: ReactNode }) {
  const [isLocked, setIsLocked] = useState<boolean>(false);
  const [lockEnabled, setLockEnabledState] = useState<boolean>(false);
  const [lockStatusReady, setLockStatusReady] = useState<boolean>(false);

  const refreshLockStatus = useCallback(async () => {
    try {
      const enabled = await readLockEnabled();
      setLockEnabledState(enabled);
      if (!enabled) {
        setIsLocked(false);
      }
    } catch (error) {
      // Sin lectura fiable no se desbloquea nada (fail-closed).
      console.error("Error refreshing lock status:", error);
    }
  }, []);

  const setLockEnabled = useCallback(async (enabled: boolean) => {
    try {
      await persistLockEnabled(enabled);
      setLockEnabledState(enabled);
      setLockStatusReady(true);
      if (!enabled) {
        setIsLocked(false);
      }
    } catch (error) {
      console.error("Error setting lock enabled:", error);
      throw error;
    }
  }, []);

  useEffect(() => {
    let mounted = true;

    const init = async () => {
      try {
        let enabled: boolean;
        try {
          enabled = await readLockEnabled();
        } catch {
          // Un reintento por si fue un fallo transitorio de
          // SecureStore; si tampoco se puede leer, se asume que
          // hay bloqueo (fail-closed) en vez de abrir la app.
          await new Promise((resolve) => setTimeout(resolve, 300));
          enabled = await readLockEnabled();
        }
        if (!mounted) return;

        setLockEnabledState(enabled);
        setIsLocked(enabled);
      } catch (error) {
        console.error("Error leyendo estado de bloqueo:", error);
        if (!mounted) return;
        setLockEnabledState(true);
        setIsLocked(true);
      } finally {
        if (mounted) setLockStatusReady(true);
      }
    };

    void init();

    return () => {
      mounted = false;
    };
  }, []);

  // Valor memoizado: sin esto, cada render del proveedor creaba un
  // objeto nuevo y re-renderizaba a todos los consumidores
  // (Cámara, Ajustes y el layout raíz).
  const value = useMemo(
    () => ({
      isLocked,
      setIsLocked,
      lockEnabled,
      lockStatusReady,
      setLockEnabled,
      refreshLockStatus,
    }),
    [isLocked, lockEnabled, lockStatusReady, setLockEnabled, refreshLockStatus]
  );

  return <LockContext.Provider value={value}>{children}</LockContext.Provider>;
}

export function useLock() {
  const context = useContext(LockContext);
  if (!context) {
    throw new Error("useLock must be used within a LockProvider");
  }
  return context;
}
