import React, {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";

export type AppDialogButtonStyle =
  | "default"
  | "cancel"
  | "destructive";

export type AppDialogType =
  | "info"
  | "success"
  | "warning"
  | "error"
  | "confirm";

export interface AppDialogButton {
  text: string;
  style?: AppDialogButtonStyle;
  onPress?: () => void | Promise<void>;
}

export interface AppDialogConfig {
  title: string;
  message: string;
  type?: AppDialogType;
  icon?: string;
  buttons?: AppDialogButton[];
}

interface AppDialogContextValue {
  dialog: AppDialogConfig | null;
  showDialog: (config: AppDialogConfig) => void;
  closeDialog: () => void;
}

const AppDialogContext =
  createContext<AppDialogContextValue | null>(null);

// Acciones en un contexto aparte, como en use-alerts: las
// pantallas solo necesitan showDialog (estable) y no deben
// re-renderizarse enteras cada vez que un diálogo se abre/cierra.
type AppDialogActionsValue = Pick<
  AppDialogContextValue,
  "showDialog" | "closeDialog"
>;

const AppDialogActionsContext =
  createContext<AppDialogActionsValue | null>(null);

export function AppDialogProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [dialog, setDialog] =
    useState<AppDialogConfig | null>(null);

  const showDialog = useCallback(
    (config: AppDialogConfig) => {
      setDialog({
        ...config,
        buttons: config.buttons?.length
          ? config.buttons
          : [{ text: "Aceptar" }],
      });
    },
    []
  );

  const closeDialog = useCallback(() => {
    setDialog(null);
  }, []);

  const actions = useMemo(
    () => ({ showDialog, closeDialog }),
    [showDialog, closeDialog]
  );
  const value = useMemo(
    () => ({ dialog, showDialog, closeDialog }),
    [dialog, showDialog, closeDialog]
  );

  return (
    <AppDialogActionsContext.Provider value={actions}>
      <AppDialogContext.Provider value={value}>
        {children}
      </AppDialogContext.Provider>
    </AppDialogActionsContext.Provider>
  );
}

export function useAppDialog() {
  const context = useContext(AppDialogContext);

  if (!context) {
    throw new Error(
      "useAppDialog debe utilizarse dentro de AppDialogProvider"
    );
  }

  return context;
}

/** Solo acciones (estables): no re-renderiza al abrir/cerrar diálogos. */
export function useAppDialogActions() {
  const context = useContext(AppDialogActionsContext);

  if (!context) {
    throw new Error(
      "useAppDialogActions debe utilizarse dentro de AppDialogProvider"
    );
  }

  return context;
}
