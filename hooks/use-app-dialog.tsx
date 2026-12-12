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
  // Identidad opcional: si ya hay un diálogo con el mismo id en la
  // cola (visible o esperando), showDialog lo ignora. Para el "CSV
  // recibido" (id = URI del CSV): una re-emisión tardía no debe
  // apilar un segundo diálogo cuyo backdrop mate los botones.
  id?: string;
  title: string;
  message: string;
  type?: AppDialogType;
  icon?: string;
  buttons?: AppDialogButton[];
  // false: el botón atrás de Android no cierra el diálogo; hay que
  // elegir una opción. Para el "CSV recibido": atrás lo cerraba sin
  // importar ni descartar y el CSV quedaba en cola sin diálogo hasta
  // reiniciar, con la interfaz bloqueada por copias posteriores.
  cancelable?: boolean;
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
  // Cola FIFO real: antes showDialog SUSTITUÍA el diálogo visible,
  // pese a que el código de arranque/importación asume que los
  // diálogos se muestran en orden. Un aviso podía pisar el
  // "CSV recibido" (o al revés) y el diálogo pisado se perdía con
  // su acción pendiente. Ahora cada diálogo espera su turno y
  // closeDialog pasa al siguiente.
  const [queue, setQueue] = useState<AppDialogConfig[]>([]);
  const dialog = queue[0] ?? null;

  const showDialog = useCallback(
    (config: AppDialogConfig) => {
      const normalized = {
        ...config,
        buttons: config.buttons?.length
          ? config.buttons
          : [{ text: "Aceptar" }],
      };
      setQueue((current) => {
        if (
          normalized.id &&
          current.some((queued) => queued.id === normalized.id)
        ) {
          console.log(
            "[LPD][DIALOG] Diálogo duplicado ignorado, id ya en cola:",
            normalized.id
          );
          return current;
        }
        return [...current, normalized];
      });
    },
    []
  );

  const closeDialog = useCallback(() => {
    setQueue((current) => current.slice(1));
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
