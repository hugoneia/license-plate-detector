// Firma corta del payload del mapa.
//
// Antes la firma retenida en memoria era el JSON completo de
// marcadores y zonas (~0,27 MB con 8.751 registros) solo para saber
// si habia que reinyectar datos al WebView. Dos hashes cyrb53 con
// semillas distintas dan una firma de pocos caracteres; el conteo
// de marcadores va delante para que un cambio de tamano nunca
// dependa solo del hash.
function cyrb53(text: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;

  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }

  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);

  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

export function mapPayloadSignature(
  rowsJson: string,
  zonesJson: string,
  markerCount: number
): string {
  const text = rowsJson + "|" + zonesJson;
  const first = cyrb53(text, 0).toString(36);
  const second = cyrb53(text, 0x9e3779b9).toString(36);

  return `${markerCount}:${first}:${second}`;
}
