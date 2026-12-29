import {
  isValidSpanishPlate,
  normalizePlateCompact,
} from "./license-plate";

/**
 * Petición externa para abrir HISTORIAL filtrado por una matrícula
 * (desde OCR: licenseplatedetector://history?plate=...&request=...).
 *
 * Estado en memoria, sin persistir la matrícula en almacenamiento ni
 * registrarla en logs:
 * - pending: petición aún no aplicada por HISTORIAL. Sobrevive a que
 *   HISTORIAL no esté montado o enfocado (frío, otra pestaña, mapa).
 * - activePlate: filtro externo vigente. El foco de HISTORIAL no lo
 *   limpia como una búsqueda normal; lo limpia el usuario al editar
 *   o borrar el buscador, o al cambiar de pestaña.
 * - returnState: "awaiting" hasta llegar a HISTORIAL, "armed" cuando
 *   atrás debe mover la tarea al fondo (volver a OCR conservando LPD
 *   en Recientes), null sin retorno especial.
 * - backBlocked: detalle o modal abierto en HISTORIAL; atrás lo
 *   consume primero esa capa y solo después el retorno a OCR.
 *
 * Cada request se consume una sola vez: el evento de URL y la URL
 * inicial pueden entregar la misma petición dos veces en frío, y
 * pulsar la misma matrícula otra vez trae un request nuevo.
 */

export type ExternalHistoryRequest = {
  id: string | null;
  plate: string;
};

type ReturnState = "awaiting" | "armed" | null;

let pendingRequest: ExternalHistoryRequest | null = null;
let activePlate: string | null = null;
let returnState: ReturnState = null;
let backBlocked = false;
const consumedRequestIds = new Set<string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeExternalHistoryRequest(
  listener: () => void
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function parseExternalHistoryUrl(
  url: string | null | undefined
): ExternalHistoryRequest | null {
  if (!url) return null;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol.toLowerCase() !== "licenseplatedetector:") {
    return null;
  }

  // licenseplatedetector://history?... llega con host "history" y
  // pathname vacío; licenseplatedetector:///history y
  // licenseplatedetector:///(tabs)/history traen la ruta en pathname.
  const host = parsed.hostname.toLowerCase();
  const path = decodeURIComponent(parsed.pathname)
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
  const route = [host, path].filter(Boolean).join("/");
  if (route !== "history" && route !== "(tabs)/history") {
    return null;
  }

  const plate = normalizePlateCompact(
    parsed.searchParams.get("plate") ?? ""
  );
  if (!isValidSpanishPlate(plate)) {
    return null;
  }

  const rawRequestId = parsed.searchParams.get("request")?.trim() ?? "";
  const id =
    rawRequestId && rawRequestId.length <= 128 ? rawRequestId : null;

  return { id, plate };
}

export function offerExternalHistoryRequest(
  request: ExternalHistoryRequest
): boolean {
  if (request.id && consumedRequestIds.has(request.id)) {
    return false;
  }
  if (pendingRequest?.id && pendingRequest.id === request.id) {
    return false;
  }

  pendingRequest = request;
  activePlate = request.plate;
  returnState = "awaiting";
  notify();
  return true;
}

export function offerExternalHistoryUrl(
  url: string | null | undefined
): boolean {
  const request = parseExternalHistoryUrl(url);
  return request ? offerExternalHistoryRequest(request) : false;
}

export function consumePendingExternalHistoryRequest():
  | ExternalHistoryRequest
  | null {
  const request = pendingRequest;
  if (!request) return null;
  pendingRequest = null;
  if (request.id) {
    consumedRequestIds.add(request.id);
  }
  return request;
}

export function hasPendingExternalHistoryRequest(): boolean {
  return pendingRequest !== null;
}

export function getActiveExternalHistoryPlate(): string | null {
  return activePlate;
}

/**
 * El usuario edita o borra el buscador: el filtro deja de ser
 * externo y el retorno especial se cancela.
 */
export function clearExternalHistoryFilter(): void {
  if (activePlate === null && returnState === null) return;
  activePlate = null;
  returnState = null;
  notify();
}

/**
 * Otra acción dentro de LPD (editor, filtro, selección, entrada
 * rápida...): se cancela solo el retorno especial, el filtro
 * externo sigue hasta que el usuario lo edite o cambie de pestaña.
 */
export function cancelExternalHistoryReturn(): void {
  if (returnState === null) return;
  returnState = null;
  notify();
}

/**
 * Sigue la ruta actual: al llegar a HISTORIAL se arma el retorno;
 * salir de HISTORIAL ya armado (cambiar de pestaña, abrir el mapa)
 * cancela el retorno y el marcador de filtro externo, para que la
 * próxima entrada a HISTORIAL limpie la búsqueda como siempre.
 */
export function noteExternalHistoryPathname(
  pathname: string | null | undefined
): void {
  if (!pathname) return;
  if (returnState === "awaiting" && pathname === "/history") {
    returnState = "armed";
    notify();
    return;
  }
  if (returnState === "armed" && pathname !== "/history") {
    returnState = null;
    activePlate = null;
    notify();
  }
}

export function setExternalHistoryBackBlocked(blocked: boolean): void {
  backBlocked = blocked;
}

export function isExternalHistoryBackBlocked(): boolean {
  return backBlocked;
}

export function isExternalHistoryReturnArmed(): boolean {
  return returnState === "armed";
}

export function canConsumeExternalHistoryReturn(): boolean {
  return returnState === "armed" && !backBlocked;
}

/**
 * Atrás en HISTORIAL sin detalle ni modal: consume el retorno
 * especial. El filtro externo queda, para que LPD siga en Recientes
 * con la matrícula al volver a ella.
 */
export function consumeExternalHistoryReturn(): boolean {
  if (returnState !== "armed" || backBlocked) {
    return false;
  }
  returnState = null;
  notify();
  return true;
}

export function resetExternalHistoryRequestForTests(): void {
  pendingRequest = null;
  activePlate = null;
  returnState = null;
  backBlocked = false;
  consumedRequestIds.clear();
  listeners.clear();
}
