const fs = require("fs");
const path = require("path");
const { withDangerousMod, withMainActivity } = require("@expo/config-plugins");

const oldSignature = `        @SuppressLint("Range")
        private fun getFileInfo(uri: Uri): Map<String, String?> {`;

const newSignature = `        @SuppressLint("Range")
        // LPD_SAFE_SHARE_INTENT_PATCH
        private fun getFileInfo(uri: Uri, fallbackMimeType: String? = null): Map<String, String?> {`;

const oldResolverNull = `            if (resolver == null) {
                notifyError("Cannot get resolver (getFileInfo)")
                return mapOf(
                    "contentUri" to uri.toString(),
                    "filePath" to instance?.getAbsolutePath(uri),
                )
            }`;

const newResolverNull = `            if (resolver == null) {
                notifyError("Cannot get resolver (getFileInfo)")
                return mapOf(
                    "contentUri" to uri.toString(),
                    "filePath" to instance?.getAbsolutePath(uri),
                    "mimeType" to (fallbackMimeType ?: "application/octet-stream"),
                )
            }`;

const oldQuery = `            val queryResult: Cursor = resolver.query(uri, null, null, null, null)!!
            queryResult.moveToFirst()
            val fileName = queryResult.getString(queryResult.getColumnIndex(OpenableColumns.DISPLAY_NAME))
            val fileSize = queryResult.getString(queryResult.getColumnIndex(OpenableColumns.SIZE))
            queryResult.close()

            val mimeType = resolver.getType(uri)!!`;

const newQuery = `            var fileName: String? = null
            var fileSize: String? = null
            var queryResult: Cursor? = null

            try {
                queryResult = resolver.query(uri, null, null, null, null)

                if (queryResult != null && queryResult.moveToFirst()) {
                    val nameColumn = queryResult.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeColumn = queryResult.getColumnIndex(OpenableColumns.SIZE)

                    if (nameColumn >= 0) {
                        fileName = queryResult.getString(nameColumn)
                    }

                    if (sizeColumn >= 0) {
                        fileSize = queryResult.getString(sizeColumn)
                    }
                } else {
                    notifyError("Cannot query file metadata for $uri")
                }
            } catch (error: Exception) {
                notifyError("Cannot read file metadata for $uri: \${error.message}")
            } finally {
                try {
                    queryResult?.close()
                } catch (error: Exception) {
                    Log.w(
                        "ExpoShareIntentModule",
                        "Cannot close file metadata cursor for $uri",
                        error
                    )
                }
            }

            val mimeType: String = try {
                resolver.getType(uri)
                    ?: fallbackMimeType
                    ?: "application/octet-stream"
            } catch (error: Exception) {
                notifyError("Cannot resolve MIME type for $uri: \${error.message}")
                fallbackMimeType ?: "application/octet-stream"
            }`;

const oldSend = `                        notifyShareIntent(mapOf( "files" to arrayOf(getFileInfo(uri), "type" to "file")))`;

const newSend = `                        notifyShareIntent(mapOf(
                            "files" to listOf(getFileInfo(uri, intent.type)),
                            "type" to "file"
                        ))`;

const oldMultiple = `                        notifyShareIntent(mapOf( "files" to uris.map { getFileInfo(it) }, "type" to "file"))`;

const newMultiple = `                        notifyShareIntent(mapOf(
                            "files" to uris.map { getFileInfo(it, intent.type) },
                            "type" to "file"
                        ))`;

function replaceOnce(source, oldText, newText, label) {
  const count = source.split(oldText).length - 1;
  if (count !== 1) {
    throw new Error(
      "No se reconoce exactamente una vez el bloque " +
      label + ". Coincidencias: " + count
    );
  }
  return source.replace(oldText, newText);
}

function kotlinBracePairs(source) {
  const stack = [];
  const pairs = new Map();
  let state = "normal";
  let blockDepth = 0;
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const c = source[i], n = source[i + 1], n2 = source[i + 2];
    if (state === "line") { if (c === "\n") state = "normal"; continue; }
    if (state === "block") {
      if (c === "/" && n === "*") { blockDepth += 1; i += 1; }
      else if (c === "*" && n === "/") { blockDepth -= 1; i += 1; if (blockDepth === 0) state = "normal"; }
      continue;
    }
    if (state === "string" || state === "char") {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if ((state === "string" && c === '"' ) || (state === "char" && c === "'")) state = "normal";
      continue;
    }
    if (state === "triple") { if (c === '"' && n === '"' && n2 === '"') { state = "normal"; i += 2; } continue; }
    if (c === "/" && n === "/") { state = "line"; i += 1; continue; }
    if (c === "/" && n === "*") { state = "block"; blockDepth = 1; i += 1; continue; }
    if (c === '"' && n === '"' && n2 === '"') { state = "triple"; i += 2; continue; }
    if (c === '"') { state = "string"; escaped = false; continue; }
    if (c === "'") { state = "char"; escaped = false; continue; }
    if (c === "{") stack.push(i);
    else if (c === "}") { if (!stack.length) throw new Error("Kotlin: llave de cierre sin apertura."); const open = stack.pop(); pairs.set(open, i); }
  }
  if (state === "block" || state === "string" || state === "triple" || state === "char" || stack.length) throw new Error("Kotlin: estructura de llaves o literales incompleta.");
  return pairs;
}

function findMatchingKotlinBrace(source, openIndex) {
  const close = kotlinBracePairs(source).get(openIndex);
  if (close === undefined) throw new Error("Kotlin: no se encuentra la llave de cierre.");
  return close;
}

function replaceKotlinIfBlock(source, condition, replacement, label) {
  const first = source.indexOf(condition);
  if (first < 0 || source.indexOf(condition, first + condition.length) >= 0) throw new Error("No se reconoce una única condición Kotlin: " + label);
  const openIndex = first + condition.lastIndexOf("{");
  const closeIndex = findMatchingKotlinBrace(source, openIndex);
  const lineStart = source.lastIndexOf("\n", first) + 1;
  const indent = source.slice(lineStart, first);
  if (!/^[ \t]*$/.test(indent)) throw new Error("Indentación Kotlin inesperada: " + label);
  return source.slice(0, lineStart) + replacement(indent) + source.slice(closeIndex + 1);
}

function assertBalancedKotlinBraces(source) {
  kotlinBracePairs(source);
  const required = [["class ExpoShareIntentModule", 1], ["ModuleDefinition {", 1], ["OnNewIntent {", 1], ["OnCreate {", 1], ["OnDestroy {", 1]];
  for (const [token, expected] of required) {
    const actual = source.split(token).length - 1;
    if (actual !== expected) throw new Error("Kotlin: " + token + " debe aparecer " + expected + " vez; aparece " + actual);
  }
  return true;
}

function applyNullableTargetFilePatch(source) {
  const marker = "LPD_NONNULL_TARGET_FILE_FOR_STREAM";
  const oldBlock = `            resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(targetFile).use { fileOut ->
                    input.copyTo(fileOut)
                }
            }
            return targetFile.path`;

  const newBlock = `            // ${marker}
            val outputFile = targetFile ?: return null
            resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(outputFile).use { fileOut ->
                    input.copyTo(fileOut)
                }
            }
            return outputFile.path`;

  if (source.includes(marker)) {
    if (
      !source.includes("val outputFile = targetFile ?: return null") ||
      !source.includes("FileOutputStream(outputFile)") ||
      !source.includes("return outputFile.path")
    ) {
      throw new Error("La corrección nullable existente está incompleta.");
    }
    return source;
  }

  const matches = source.split(oldBlock).length - 1;
  if (matches !== 1) {
    throw new Error(
      "Se esperaba exactamente un bloque getDataColumn original; encontrados: " + matches
    );
  }

  return source.replace(oldBlock, newBlock);
}

function countText(source, value) {
  if (typeof source !== "string" || typeof value !== "string") {
    throw new Error("countText requiere dos cadenas de texto.");
  }
  return source.split(value).length - 1;
}
// Singleton del módulo LAST-WINS: antes first-wins (OnCreate solo
// registraba si instance era null), así que instance podía seguir
// apuntando a una actividad muerta tras recrearse y moveTaskToBack /
// notify actuaban sobre ella o fallaban. Ahora el módulo más nuevo
// siempre toma el relevo; OnDestroy solo limpia si es el propietario.
function applySingletonLifecyclePatch(source) {
  const marker = "LPD_MODULE_LAST_WINS";

  const cleanBlock = `        OnCreate {
            instance = this@ExpoShareIntentModule
        }

        OnDestroy {
            instance = null
        }`;

  const firstWinsBlock = `        OnCreate {
            // LPD_PRIMARY_MODULE_LIFECYCLE_CREATE
            if (instance == null) {
                instance = this@ExpoShareIntentModule
                Log.i("LPDShareIntent", "Módulo principal registrado")
            } else {
                Log.i("LPDShareIntent", "Se conserva el módulo principal existente")
            }
        }

        OnDestroy {
            // LPD_PRIMARY_MODULE_LIFECYCLE_DESTROY
            if (instance === this@ExpoShareIntentModule) {
                instance = null
                Log.i("LPDShareIntent", "Módulo principal liberado")
            } else {
                Log.i("LPDShareIntent", "Se ignora destrucción de módulo no propietario")
            }
        }`;

  const newBlock = `        OnCreate {
            // LPD_PRIMARY_MODULE_LIFECYCLE_CREATE
            // LPD_MODULE_LAST_WINS: el módulo más nuevo siempre toma el
            // relevo; conservar el primero dejaba instance apuntando a
            // una actividad muerta tras recrearse.
            if (instance != null && instance !== this@ExpoShareIntentModule) {
                Log.i("LPDShareIntent", "Módulo anterior sustituido por el nuevo (last-wins)")
            }
            instance = this@ExpoShareIntentModule
            Log.i("LPDShareIntent", "Módulo principal registrado (last-wins)")
        }

        OnDestroy {
            // LPD_PRIMARY_MODULE_LIFECYCLE_DESTROY
            if (instance === this@ExpoShareIntentModule) {
                instance = null
                Log.i("LPDShareIntent", "Módulo principal liberado")
            } else {
                Log.i("LPDShareIntent", "Se ignora destrucción de módulo no propietario")
            }
        }`;

  if (source.includes(marker)) {
    const valid =
      source.includes("Módulo anterior sustituido por el nuevo (last-wins)") &&
      source.includes("instance === this@ExpoShareIntentModule") &&
      !source.includes("Se conserva el módulo principal existente") &&
      !source.includes(cleanBlock);
    if (!valid) {
      throw new Error("El parche last-wins existente está incompleto.");
    }
    return source;
  }

  for (const oldBlock of [firstWinsBlock, cleanBlock]) {
    const matches = source.split(oldBlock).length - 1;
    if (matches === 1) {
      return source.replace(oldBlock, newBlock);
    }
    if (matches > 1) {
      throw new Error(
        "Se esperaba exactamente un bloque OnCreate/OnDestroy; encontrados: " + matches
      );
    }
  }

  throw new Error("No se reconoce el bloque OnCreate/OnDestroy original ni el first-wins.");
}


// Puerta de la intrusa ANTES de la superficie React (2026-12-14,
// análisis cruzado vídeo+bugreport). El selector de compartir
// entrega ACTION_SEND dentro de la tarea emisora, sin
// FLAG_ACTIVITY_NEW_TASK (con NEW_DOCUMENT|MULTIPLE_TASK|
// FORWARD_RESULT), y Android crea una segunda MainActivity intrusa
// DENTRO de la tarea de la app emisora pese a launchMode singleTask.
// La versión anterior redirigía dentro de handleShareIntent del
// módulo, pero eso solo corre cuando JS ya arrancó en la intrusa:
// montaba una segunda superficie React/RootLayout en el mismo
// proceso, que sobrescribía la referencia global del contenedor de
// navegación de expo-router; al cerrar la intrusa, el mapa quedaba
// muerto en caliente (isReady falso, la guarda abandonaba) y en
// frío el diálogo dependía de una segunda lectura getShareIntent
// con dos forwards por emisión.
//
// Ahora la puerta va en MainActivity.onCreate, antes de
// super.onCreate (y antes del registro del splash): si la
// actividad no es raíz de su tarea y la acción es compartir
// (SEND/SEND_MULTIPLE; el VIEW de deep-link no se toca), relanza el
// mismo intent como lanzamiento normal NEW_TASK|CLEAR_TOP|
// SINGLE_TOP al componente propio, asegura el permiso de lectura
// del CSV y hace finish() sin llamar a super. La intrusa nunca
// monta JS: ni RootLayout, ni listener del singleton, ni módulo.
// Un solo camino en frío y en caliente:
// - En caliente, NEW_TASK busca la tarea por afinidad/raíz: la de
//   la emisora tiene raíz y afinidad ajenas, así que no es
//   candidata aunque contenga a la intrusa; la propia, con
//   MainActivity de raíz, sí. CLEAR_TOP actúa dentro de esa tarea
//   y SINGLE_TOP/singleTask hacen que la raíz superviviente reciba
//   onNewIntent sin recrearse: un único forward, al módulo de la
//   raíz ya montada.
// - En frío, sin tarea propia, NEW_TASK crea la tarea propia y la
//   nueva MainActivity es su raíz: super.onCreate, el listener
//   arma el singleton una vez y JS lo lee con getShareIntent.
// Fuera NEW_DOCUMENT|MULTIPLE_TASK|FORWARD_RESULT|PREVIOUS_IS_TOP,
// que ataban la instancia a la tarea emisora.
//
// Permiso de lectura del CSV: la copia Intent(intent) conserva
// data/type/extras (EXTRA_STREAM) y ClipData; se añade
// FLAG_GRANT_READ_URI_PERMISSION y además grantUriPermission
// explícito al paquete propio para data y EXTRA_STREAM (el flag
// solo cubre data y ClipData, no el Uri del extra).
//
// Si el lanzamiento mismo falla, la intrusa se cierra igual sin
// montar JS y el fallo queda en logcat (Log.e): procesar en sitio
// era justo lo que rompía la navegación. La raíz (isTaskRoot)
// sigue normal: sin bucle posible. isTaskRoot/intent/finish son
// válidos antes de super.onCreate: la actividad ya está adjunta
// (attach) cuando Android llama a onCreate.
const INTRUDER_GATE_MARKER = "LPD_INTRUDER_GATE_BEFORE_REACT_20261214";

function buildIntruderGateBlock(indent) {
  const i = indent;
  const i2 = indent + "    ";
  const i3 = indent + "        ";
  const i4 = indent + "            ";
  const i5 = indent + "                ";
  return [
    i + "// " + INTRUDER_GATE_MARKER + ": puerta de la intrusa antes",
    i + "// de super.onCreate. Si esta MainActivity no es raíz de su",
    i + "// tarea y la acción es compartir, nació dentro de la tarea",
    i + "// emisora: relanzar a la tarea propia y finish() sin montar",
    i + "// JS (una segunda superficie React rompía el contenedor de",
    i + "// navegación y dejaba el mapa muerto). Ver el plugin",
    i + "// with-safe-share-intent para el análisis completo.",
    i + "val gateIntent = intent",
    i + "val gateAction = gateIntent?.action",
    i + "if (!isTaskRoot && (gateAction == android.content.Intent.ACTION_SEND || gateAction == android.content.Intent.ACTION_SEND_MULTIPLE)) {",
    i2 + 'android.util.Log.i("LPDShareIntent", "puerta-intrusa decision=relanzar-a-tarea-propia taskId=" + taskId + " isTaskRoot=false action=" + gateAction + " type=" + gateIntent?.type + " flags=" + gateIntent?.flags)',
    i2 + "try {",
    i3 + "val relaunchedIntent = android.content.Intent(gateIntent!!).apply {",
    i4 + "component = android.content.ComponentName(packageName, javaClass.name)",
    i4 + "flags = (flags and (android.content.Intent.FLAG_ACTIVITY_NEW_DOCUMENT or android.content.Intent.FLAG_ACTIVITY_MULTIPLE_TASK or android.content.Intent.FLAG_ACTIVITY_FORWARD_RESULT or android.content.Intent.FLAG_ACTIVITY_PREVIOUS_IS_TOP).inv()) or android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP or android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP or android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION",
    i3 + "}",
    i3 + "// Asegurar la lectura del CSV en la raíz tras el",
    i3 + "// relanzamiento: grant explícito al paquete propio para",
    i3 + "// data y EXTRA_STREAM (uno o varios).",
    i3 + "try {",
    i4 + "val streamExtraForGrant = try { gateIntent.extras?.get(android.content.Intent.EXTRA_STREAM) } catch (error: Exception) { null }",
    i4 + "val urisToGrant = mutableListOf<android.net.Uri>()",
    i4 + "gateIntent.data?.let { urisToGrant.add(it) }",
    i4 + "(streamExtraForGrant as? android.net.Uri)?.let { urisToGrant.add(it) }",
    i4 + "(streamExtraForGrant as? ArrayList<*>)?.forEach { item -> (item as? android.net.Uri)?.let { urisToGrant.add(it) } }",
    i4 + "for (uriToGrant in urisToGrant) {",
    i5 + "try {",
    i5 + "    grantUriPermission(packageName, uriToGrant, android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)",
    i5 + "} catch (error: Exception) {",
    i5 + '    android.util.Log.w("LPDShareIntent", "puerta-intrusa grantUriPermission al paquete propio fallo taskId=" + taskId, error)',
    i5 + "}",
    i4 + "}",
    i3 + "} catch (error: Exception) {",
    i4 + 'android.util.Log.w("LPDShareIntent", "puerta-intrusa no se pudo asegurar el permiso de lectura del CSV taskId=" + taskId, error)',
    i3 + "}",
    i3 + "startActivity(relaunchedIntent)",
    i3 + 'android.util.Log.i("LPDShareIntent", "puerta-intrusa decision=entregado-a-tarea-propia taskId=" + taskId)',
    i2 + "} catch (error: Exception) {",
    i3 + 'android.util.Log.e("LPDShareIntent", "puerta-intrusa decision=fallo-relanzar-a-tarea-propia taskId=" + taskId + " action=" + gateAction + " type=" + gateIntent?.type, error)',
    i2 + "}",
    i2 + "// Entregado o no, la intrusa muere sin llamar a super:",
    i2 + "// nunca monta una segunda superficie React.",
    i2 + "finish()",
    i2 + "return",
    i + "}",
    i + "if (gateAction == android.content.Intent.ACTION_SEND || gateAction == android.content.Intent.ACTION_SEND_MULTIPLE) {",
    i2 + 'android.util.Log.i("LPDShareIntent", "puerta-intrusa decision=procesar-en-raiz taskId=" + taskId + " isTaskRoot=" + isTaskRoot + " action=" + gateAction + " type=" + gateIntent?.type + " flags=" + gateIntent?.flags)',
    i + "}",
  ].join("\n");
}

function applyMainActivityGatePatch(source) {
  if (source.includes(INTRUDER_GATE_MARKER)) {
    const required = [
      "val gateIntent = intent",
      "if (!isTaskRoot && (gateAction == android.content.Intent.ACTION_SEND || gateAction == android.content.Intent.ACTION_SEND_MULTIPLE)) {",
      "android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_CLEAR_TOP or android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP or android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION",
      "grantUriPermission(packageName, uriToGrant, android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)",
      "startActivity(relaunchedIntent)",
      "puerta-intrusa decision=relanzar-a-tarea-propia",
      "puerta-intrusa decision=procesar-en-raiz",
    ];
    for (const token of required) {
      if (!source.includes(token)) {
        throw new Error("La puerta de la intrusa existente está incompleta: falta " + token);
      }
    }
    if (countText(source, INTRUDER_GATE_MARKER) !== 1) {
      throw new Error("La puerta de la intrusa aparece más de una vez.");
    }
    const gateIndex = source.indexOf(INTRUDER_GATE_MARKER);
    const superIndex = source.indexOf("super.onCreate(");
    if (superIndex < 0 || gateIndex > superIndex) {
      throw new Error("La puerta de la intrusa debe ir antes de super.onCreate.");
    }
    return source;
  }
  const onCreatePattern = /^([ \t]*)override fun onCreate\(savedInstanceState: Bundle\?\) \{[ \t]*$/gm;
  const matches = Array.from(source.matchAll(onCreatePattern));
  if (matches.length !== 1) {
    throw new Error(
      "No se reconoce un único onCreate de MainActivity. Coincidencias: " + matches.length
    );
  }
  // Indentación del cuerpo generado (la plantilla Expo usa 2
  // espacios por nivel): la de la primera línea no vacía tras
  // onCreate, si es mayor que la de la firma.
  const afterOnCreate = source.slice(matches[0].index + matches[0][0].length);
  const bodyIndentMatch = afterOnCreate.match(/\n([ \t]+)\S/);
  const indent =
    bodyIndentMatch && bodyIndentMatch[1].length > matches[0][1].length
      ? bodyIndentMatch[1]
      : matches[0][1] + "    ";
  return source.replace(
    onCreatePattern,
    (match) => match + "\n" + buildIntruderGateBlock(indent)
  );
}

// La redirección dentro del módulo share-intent queda inalcanzable
// con la puerta en MainActivity (la intrusa nunca monta JS) y se
// retira: ni relanzamiento desde handleShareIntent, ni proceso en
// sitio, ni clasificación por la actividad actual. El módulo solo
// emite en la raíz. Se reconocen el bloque limpio de 8.0.1, el
// proceso en sitio, la redirección con AppTask y el relanzamiento
// de 2026-12-13; todos se sustituyen por el marcador de retirada.
const MODULE_REDIRECT_REMOVED_MARKER = "LPD_MODULE_REDIRECT_REMOVED_20261214";

const MODULE_REDIRECT_CONDITIONS = [
  "if (activity != null && !activity.isTaskRoot && (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE || intent.action == Intent.ACTION_VIEW)) {",
  "if (activity != null && !activity.isTaskRoot && intent.type != null && (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE || intent.action == Intent.ACTION_VIEW)) {",
  "if (!fromNewIntent && activity != null && !activity.isTaskRoot) {",
  "if (activity != null && !activity.isTaskRoot) {",
];

function removeModuleRedirect(source) {
  const present = MODULE_REDIRECT_CONDITIONS.filter(
    (condition) => countText(source, condition) > 0
  );
  if (source.includes(MODULE_REDIRECT_REMOVED_MARKER)) {
    if (present.length !== 0) {
      throw new Error("Sigue presente una redirección en el módulo pese al marcador de retirada.");
    }
    return source;
  }
  if (present.length !== 1 || countText(source, present[0]) !== 1) {
    throw new Error(
      "No se reconoce un único bloque de actividad no raíz para retirar. Condiciones presentes: " +
        present.length
    );
  }
  return replaceKotlinIfBlock(
    source,
    present[0],
    (indent) =>
      indent + "// " + MODULE_REDIRECT_REMOVED_MARKER + ": la intrusa se\n" +
      indent + "// relanza en MainActivity antes de super.onCreate y nunca\n" +
      indent + "// monta JS; aquí solo emite la raíz, sin clasificar por\n" +
      indent + "// la actividad actual.",
    "retirada de la redirección del módulo"
  );
}

// getShareIntent limpiaba el singleton tras handleShareIntent sin
// mirar si seguía siendo el mismo objeto. Con la redirección en frío,
// la raíz relanzada re-arma el singleton en onCreate con el intent
// relanzado; si la limpieza de la intrusa llegara después, borraría
// ese intent y el CSV se perdería. Solo se limpia por identidad.
function applySingletonIdentityPatch(source) {
  const marker = "LPD_SINGLETON_IDENTITY_CLEAR";
  if (source.includes(marker)) {
    if (
      !source.includes("val handledSingletonIntent = ExpoShareIntentSingleton.intent") ||
      !source.includes("if (ExpoShareIntentSingleton.intent === handledSingletonIntent)")
    ) {
      throw new Error("El parche de identidad del singleton está incompleto.");
    }
    return source;
  }
  const oldBlock =
    "                handleShareIntent(ExpoShareIntentSingleton.intent!!);\n" +
    "                ExpoShareIntentSingleton.intent = null";
  const newBlock =
    "                // " + marker + ": solo limpiar si sigue siendo el\n" +
    "                // mismo objeto; la raíz relanzada puede haber\n" +
    "                // re-armado el singleton con su propio intent.\n" +
    "                val handledSingletonIntent = ExpoShareIntentSingleton.intent\n" +
    "                handleShareIntent(handledSingletonIntent!!)\n" +
    "                if (ExpoShareIntentSingleton.intent === handledSingletonIntent) {\n" +
    "                    ExpoShareIntentSingleton.intent = null\n" +
    "                }";
  return replaceOnce(source, oldBlock, newBlock, "limpieza singleton por identidad");
}

function validateNoModuleRedirect(result) {
  const required = [
    MODULE_REDIRECT_REMOVED_MARKER,
    "LPD_SINGLETON_IDENTITY_CLEAR",
    "if (ExpoShareIntentSingleton.intent === handledSingletonIntent)",
  ];
  for (const token of required) {
    if (!result.includes(token)) {
      throw new Error("Retirada de la redirección incompleta: falta " + token);
    }
  }
  // Sin ramas muertas en el módulo: ni la redirección antigua en
  // ninguna de sus formas, ni clasificación por actividad actual
  // en los logs de emisión/consumo. moveTaskToBack conserva su
  // isTaskRoot (retorno en un atrás, no es la redirección).
  const forbidden = [
    "LPD_INTRUDER_RELAUNCH_20261213",
    "LPD_TASK_REDIRECT_20261213",
    "LPD_NON_ROOT_PROCESS_IN_PLACE",
    "LPD_PROCESS_IN_PLACE_NO_FORWARD",
    "LPD_HOT_TASK_FORWARD_TO_EXISTING_TASK",
    "existingTask",
    "forwardedIntent",
    "appTasks",
    "val relaunchedIntent",
    "decision=relanzar-a-tarea-propia",
    "decision=fallo-relanzar-a-tarea-propia",
    "decision=procesar-en-sitio-ultimo-recurso",
    "decision=reenviara-tarea-propia",
    "decision=relanzar-raiz-propia",
    "procesar-en-raiz",
    "evaluar-redireccion",
    '" isTaskRoot="',
    ' + " stream=" + streamExtra',
    ...MODULE_REDIRECT_CONDITIONS,
  ];
  for (const token of forbidden) {
    if (result.includes(token)) {
      throw new Error("Retirada de la redirección incompleta: sigue presente " + token);
    }
  }
  return true;
}

const FORENSIC_MARKER = "LPD_INTENT_FORENSIC_20261212";

// Arreglos forenses del intent en caliente (2026-12-12). Causa raíz:
// el intent nativo nunca se consumía. clearShareIntent solo anulaba
// el singleton; activity.intent seguía siendo el ACTION_SEND, así
// que al recrearse la actividad el listener volvía a armar el
// singleton y el refresh de AppState re-emitía el CSV ya importado
// o cancelado -> diálogo duplicado debajo, cuyo backdrop mataba los
// botones de mapa. El consumo se mantiene. Lo que NO se mantiene es
// ninguna redirección dentro del módulo: el bugreport de 2026-12-13
// probó que el chooser crea una segunda MainActivity dentro de la
// tarea emisora (SEND sin NEW_TASK), y el análisis de 2026-12-14
// que redirigir desde handleShareIntent llegaba tarde, con JS ya
// montado en la intrusa. La puerta va ahora en MainActivity antes
// de super.onCreate (applyMainActivityGatePatch); el módulo solo
// emite en la raíz y no clasifica por la actividad actual.
function validateForensicPatch(result) {
  const required = [
    FORENSIC_MARKER,
    "LPD_MODULE_LAST_WINS",
    MODULE_REDIRECT_REMOVED_MARKER,
    "LPD_SINGLETON_IDENTITY_CLEAR",
    "LPD_CLEAR_CONSUMES_INTENT",
    "LPD_MOVE_TASK_TO_BACK",
    "handleShareIntent(intent: Intent, fromNewIntent: Boolean = false)",
    "handleShareIntent(it, fromNewIntent = true)",
    "handleShareIntent(handledSingletonIntent!!)",
    // Log de origen, con o sin contador de emisiones delante:
    "origen=\" + (if (fromNewIntent) \"OnNewIntent\" else \"getShareIntent\")",
    'consumeShareIntent(activity, if (fromNewIntent) "OnNewIntent" else "getShareIntent")',
    'Function("moveTaskToBack")',
    "activity.moveTaskToBack(true)",
    "activity.finish()",
  ];
  for (const token of required) {
    if (!result.includes(token)) {
      throw new Error("Parche forense incompleto: falta " + token);
    }
  }
  const forbidden = [
    "LPD_NON_ROOT_PROCESS_IN_PLACE",
    "LPD_HOT_TASK_FORWARD_TO_EXISTING_TASK",
    "handleShareIntent(intent, fromNewIntent = true)",
    "Se conserva el módulo principal existente",
    ' + " stream=" + streamExtra',
  ];
  for (const token of forbidden) {
    if (result.includes(token)) {
      throw new Error("Parche forense incompleto: sigue presente " + token);
    }
  }
  if (countText(result, "setIntent(Intent())") < 2) {
    throw new Error(
      "Parche forense incompleto: el intent debe consumirse en handleShareIntent y en clearShareIntent."
    );
  }
  if (countText(result, "ExpoShareIntentSingleton.isPending = false") < 3) {
    throw new Error(
      "Parche forense incompleto: isPending debe limpiarse en getShareIntent, al consumir y en clearShareIntent."
    );
  }
  validateNoModuleRedirect(result);
  return true;
}

function applyForensicPatch(source) {
  let result = source;

  if (result.includes(FORENSIC_MARKER)) {
    // Migración desde cualquier redirección anterior en el módulo
    // (proceso en sitio, AppTask.startActivity() o relanzamiento
    // de 2026-12-13): retirar el bloque no raíz, quitar la URI y
    // la clasificación por actividad actual de los logs, y aplicar
    // la limpieza del singleton por identidad. Si ya está retirado,
    // removeModuleRedirect no toca nada (idempotente).
    result = removeModuleRedirect(result);
    result = result.replace(
      /^ {12}val streamExtra = try \{ intent\.extras\?\.get\(Intent\.EXTRA_STREAM\) \} catch \(error: Exception\) \{ null \}\n/m,
      ""
    );
    result = result.replace(' + " stream=" + streamExtra', "");
    // Log de origen: fuera taskId/isTaskRoot/decision según la
    // actividad actual; quedan emision/origen/action/type/flags.
    result = result.replace(
      / \+ " taskId=" \+ \(activity\?\.taskId \?: "sin-actividad"\) \+ " isTaskRoot=" \+ \(activity\?\.isTaskRoot \?: "sin-actividad"\)(?: \+ " decision=" \+ \(if \(activity\?\.isTaskRoot == true\) "procesar-en-raiz" else "evaluar-redireccion"\))? \+ " action="/,
      ' + " action="'
    );
    // Log de consumo: fuera taskId/isTaskRoot de la actividad.
    result = result.replace(
      'Log.i("LPDShareIntent", "Intent consumido tras emitir: origen=" + origin + " taskId=" + (activity?.taskId ?: "sin-actividad") + " isTaskRoot=" + (activity?.isTaskRoot ?: "sin-actividad"))',
      'Log.i("LPDShareIntent", "Intent consumido tras emitir: origen=" + origin)'
    );
    result = applySingletonIdentityPatch(result);
    validateForensicPatch(result);
    return result;
  }

  // 1. handleShareIntent sabe su origen (OnNewIntent en caliente o
  // getShareIntent en frío) para logs y consumo.
  if (
    !result.includes(
      "handleShareIntent(intent: Intent, fromNewIntent: Boolean = false)"
    )
  ) {
    const signaturePattern =
      /^([ \t]*)(private[ \t]+)?fun handleShareIntent\(intent: Intent\)[ \t]*\{/gm;
    const signatureMatches = Array.from(result.matchAll(signaturePattern));
    if (signatureMatches.length !== 1) {
      throw new Error(
        "No se reconoce una única función handleShareIntent. Coincidencias: " +
          signatureMatches.length
      );
    }
    result = result.replace(signaturePattern, function (match, indent, modifier) {
      return (
        indent +
        "// LPD_NO_RELAUNCH_ON_NEW_INTENT\n" +
        indent +
        (modifier || "") +
        "fun handleShareIntent(intent: Intent, fromNewIntent: Boolean = false) {"
      );
    });
  }

  // 2. OnNewIntent marca su origen. Se normaliza también la
  // indentación que dejaba el parche anterior.
  const messyNewIntent =
    /^([ \t]*)OnNewIntent \{\n[ \t]*Log\.i\("LPDShareIntent", "OnNewIntent recibido"\)\n[ \t]*handleShareIntent\(it, fromNewIntent = true\)\n\1\}/gm;
  if (Array.from(result.matchAll(messyNewIntent)).length === 1) {
    result = result.replace(messyNewIntent, function (match, indent) {
      const inner = indent + "    ";
      return (
        indent +
        "OnNewIntent {\n" +
        inner +
        'Log.i("LPDShareIntent", "OnNewIntent recibido")\n' +
        inner +
        "handleShareIntent(it, fromNewIntent = true)\n" +
        indent +
        "}"
      );
    });
  } else if (!result.includes("handleShareIntent(it, fromNewIntent = true)")) {
    const newIntentPattern =
      /^([ \t]*)OnNewIntent \{\n[ \t]*handleShareIntent\(it\)\n\1\}/gm;
    const newIntentMatches = Array.from(result.matchAll(newIntentPattern));
    if (newIntentMatches.length !== 1) {
      throw new Error(
        "No se reconoce un único bloque OnNewIntent. Coincidencias: " +
          newIntentMatches.length
      );
    }
    result = result.replace(newIntentPattern, function (match, indent) {
      const inner = indent + "    ";
      return (
        indent +
        "OnNewIntent {\n" +
        inner +
        'Log.i("LPDShareIntent", "OnNewIntent recibido")\n' +
        inner +
        "handleShareIntent(it, fromNewIntent = true)\n" +
        indent +
        "}"
      );
    });
  }

  // 3. Fuera la redirección de actividad no raíz del módulo
  // (también la que trae expo-share-intent 8.0.1 de serie): la
  // intrusa se relanza en MainActivity antes de montar JS y aquí
  // solo emite la raíz.
  result = removeModuleRedirect(result);

  // 4. Log discriminante en cada emisión: origen y
  // action/type/flags, sin clasificar por la actividad actual y
  // sin URI del stream (puede llevar nombre sensible). Visible en
  // release (Log.i) para el bugreport.
  const originLogLines =
    '            Log.i("LPDShareIntent", "handleShareIntent origen=" + (if (fromNewIntent) "OnNewIntent" else "getShareIntent") + " action=" + intent.action + " type=" + intent.type + " flags=" + intent.flags)';
  const oldOriginLog =
    '            Log.i("LPDShareIntent", "handleShareIntent fromNewIntent=" + fromNewIntent + " isTaskRoot=" + (activity?.isTaskRoot ?: "no-activity"))';
  if (countText(result, oldOriginLog) === 1) {
    result = result.replace(oldOriginLog, originLogLines);
  } else {
    const activityLine = "            val activity = instance?.currentActivity";
    if (countText(result, activityLine) !== 1) {
      throw new Error("No se reconoce una única obtención de currentActivity.");
    }
    result = result.replace(activityLine, activityLine + "\n" + originLogLines);
  }

  // 5. Helper de consumo: singleton a null, isPending false y el
  // intent de la actividad sustituido por uno vacío, para que una
  // recreación no vuelva a armar el singleton con el ACTION_SEND.
  const notifyErrorBlock = `        private fun notifyError(message: String) {
            instance!!.sendEvent("onError", mapOf("value" to message))
        }`;
  const consumeHelper = notifyErrorBlock + `

        // LPD_INTENT_FORENSIC_20261212
        // Consumir el intent tras emitirlo a JS: el valor ya viajó en
        // el evento onChange (JS encola su copia), así que limpiar
        // singleton y actividad aquí no pierde el share en frío y
        // evita que recreación/AppState lo re-emitan tras importar
        // o cancelar.
        private fun consumeShareIntent(activity: Activity?, origin: String) {
            ExpoShareIntentSingleton.intent = null
            ExpoShareIntentSingleton.isPending = false
            try {
                activity?.setIntent(Intent())
            } catch (error: Exception) {
                Log.w("LPDShareIntent", "No se pudo consumir el intent de la actividad (" + origin + ")", error)
            }
            Log.i("LPDShareIntent", "Intent consumido tras emitir: origen=" + origin)
        }`;
  result = replaceOnce(result, notifyErrorBlock, consumeHelper, "helper de consumo");

  // 6. Consumir al final de handleShareIntent, tras notify. Si
  // intent.type es null no es un share (p. ej. MAIN) y el return
  // temprano anterior no consume nada.
  const handleTail = `                } else {
                    notifyError("Invalid action for file sharing: " + intent.action)
                }
            }
        }`;
  const handleTailConsumed = `                } else {
                    notifyError("Invalid action for file sharing: " + intent.action)
                }
            }
            consumeShareIntent(activity, if (fromNewIntent) "OnNewIntent" else "getShareIntent")
        }`;
  result = replaceOnce(result, handleTail, handleTailConsumed, "consumo tras emitir");

  // 7. clearShareIntent también consume el intent de la actividad,
  // no solo el singleton: es la segunda línea si el framework
  // repuso activity.intent tras OnNewIntent.
  const oldClear = `        Function("clearShareIntent") { _: String ->
            ExpoShareIntentSingleton.intent = null
        }`;
  const newClear = `        Function("clearShareIntent") { _: String ->
            // LPD_CLEAR_CONSUMES_INTENT
            ExpoShareIntentSingleton.intent = null
            ExpoShareIntentSingleton.isPending = false
            instance?.currentActivity?.setIntent(Intent())
            Log.i("LPDShareIntent", "clearShareIntent: intent consumido (singleton y actividad)")
        }`;
  result = replaceOnce(result, oldClear, newClear, "clearShareIntent consume");

  // 8. moveTaskToBack: si la actividad es raíz mueve la tarea al
  // fondo; si no es raíz, finish() revela la app anterior sin
  // mover una tarea ajena. Se registra el resultado.
  const oldMove = `        // LPD_MOVE_TASK_TO_BACK
        Function("moveTaskToBack") {
            instance?.currentActivity?.moveTaskToBack(true) ?: false
        }`;
  const newMove = `        // LPD_MOVE_TASK_TO_BACK
        Function("moveTaskToBack") {
            val activity = instance?.currentActivity
            if (activity == null) {
                Log.w("LPDShareIntent", "moveTaskToBack sin actividad actual")
                false
            } else if (activity.isTaskRoot) {
                val moved = activity.moveTaskToBack(true)
                Log.i("LPDShareIntent", "moveTaskToBack raíz taskId=" + activity.taskId + " resultado=" + moved)
                moved
            } else {
                Log.i("LPDShareIntent", "moveTaskToBack no raíz taskId=" + activity.taskId + ": finish() para revelar la app anterior")
                activity.finish()
                true
            }
        }`;
  if (countText(result, oldMove) === 1) {
    result = result.replace(oldMove, newMove);
  } else if (!result.includes('Function("moveTaskToBack")')) {
    result = replaceOnce(
      result,
      newClear,
      newClear + "\n\n" + newMove,
      "inserción moveTaskToBack"
    );
  } else {
    throw new Error("Bloque moveTaskToBack existente no reconocido.");
  }

  // 9. Log en getShareIntent: qué había en el singleton al refrescar.
  const getShareAnchor = `        AsyncFunction("getShareIntent") { _: String ->
            // get the Intent from onCreate activity (app not running in background)
            ExpoShareIntentSingleton.isPending = false`;
  const getShareLogged = `        AsyncFunction("getShareIntent") { _: String ->
            // get the Intent from onCreate activity (app not running in background)
            Log.i("LPDShareIntent", "getShareIntent: isPending=" + ExpoShareIntentSingleton.isPending + " singletonAction=" + ExpoShareIntentSingleton.intent?.action + " singletonType=" + ExpoShareIntentSingleton.intent?.type)
            ExpoShareIntentSingleton.isPending = false`;
  result = replaceOnce(result, getShareAnchor, getShareLogged, "log getShareIntent");

  // 10. Limpieza del singleton por identidad (ver
  // applySingletonIdentityPatch): la intrusa no debe borrar el
  // intent re-armado por la raíz relanzada en frío.
  result = applySingletonIdentityPatch(result);

  validateForensicPatch(result);
  return result;
}

// Contador de emisiones nativo: cada handleShareIntent numera su
// emisión en el log (emision=N). Si un mismo share aparece con
// emision=1,2,3 en logcat, la re-emisión es nativa; si solo hay
// una emisión y aun así salieran dos diálogos, el duplicado sería
// JS. Solo log: no cambia ningún flujo.
function applyEmissionCounterPatch(source) {
  const marker = "LPD_EMISSION_COUNTER";
  if (source.includes(marker)) {
    if (
      !source.includes("private var emissionCounter = 0") ||
      !source.includes("emissionCounter += 1") ||
      !source.includes('"handleShareIntent emision=" + emissionCounter')
    ) {
      throw new Error("El parche del contador de emisiones está incompleto.");
    }
    return source;
  }

  let result = replaceOnce(
    source,
    "        private var instance: ExpoShareIntentModule? = null\n",
    "        private var instance: ExpoShareIntentModule? = null\n" +
      "        // LPD_EMISSION_COUNTER: numera cada emisión del intent en el log.\n" +
      "        private var emissionCounter = 0\n",
    "campo contador de emisiones"
  );

  const originLog =
    '            Log.i("LPDShareIntent", "handleShareIntent origen=" + (if (fromNewIntent) "OnNewIntent" else "getShareIntent")';
  result = replaceOnce(
    result,
    originLog,
    "            emissionCounter += 1\n" +
      '            Log.i("LPDShareIntent", "handleShareIntent emision=" + emissionCounter + " origen=" + (if (fromNewIntent) "OnNewIntent" else "getShareIntent")',
    "log con contador de emisiones"
  );

  return result;
}

function applyPatch(source) {
  let result = source;
  result = applyNullableTargetFilePatch(result);
  result = applySingletonLifecyclePatch(result);

  const baseMarker = "LPD_SAFE_SHARE_INTENT_PATCH";

  const baseValid =
    result.includes("fallbackMimeType: String? = null") &&
    result.includes("getFileInfo(uri, intent.type)") &&
    result.includes("getFileInfo(it, intent.type)") &&
    !result.includes("resolver.query(uri, null, null, null, null)!!") &&
    !result.includes("resolver.getType(uri)!!");

  if (result.includes(baseMarker)) {
    if (!baseValid) {
      throw new Error("El parche base Kotlin está incompleto.");
    }
  } else {
    result = replaceOnce(result, oldSignature, newSignature, "firma getFileInfo");
    result = replaceOnce(result, oldResolverNull, newResolverNull, "resolver nulo");
    result = replaceOnce(result, oldQuery, newQuery, "consulta de metadatos");
    result = replaceOnce(result, oldSend, newSend, "ACTION_SEND");
    result = replaceOnce(result, oldMultiple, newMultiple, "ACTION_SEND_MULTIPLE");
  }

  if (!result.includes(baseMarker) ||
      !result.includes("fallbackMimeType: String? = null") ||
      !result.includes("getFileInfo(uri, intent.type)") ||
      !result.includes("getFileInfo(it, intent.type)") ||
      result.includes("resolver.query(uri, null, null, null, null)!!") ||
      result.includes("resolver.getType(uri)!!")) {
    throw new Error("La validación del parche base ha fallado.");
  }

  result = applyForensicPatch(result);
  result = applyEmissionCounterPatch(result);
  return result;
}

function applyListenerPatch(source) {
  const marker = "LPD_SHARE_INTENT_LISTENER_FIRST";

  if (source.includes(marker)) {
    const markerIndex = source.indexOf(marker);
    const onChangeIndex = source.indexOf('addListener("onChange"');
    const onErrorIndex = source.indexOf('addListener("onError"');
    const readyIndex = source.indexOf("setIsReady(true);", markerIndex);
    const refreshIndex = source.indexOf("refreshShareIntent();", markerIndex);

    if (
      onChangeIndex < 0 ||
      onErrorIndex < 0 ||
      markerIndex < onChangeIndex ||
      markerIndex < onErrorIndex ||
      readyIndex >= 0 ||
      refreshIndex < 0 ||
      refreshIndex - markerIndex > 160
    ) {
      throw new Error("El parche JavaScript existente está incompleto o alterado.");
    }

    const mountEffect = source.match(
      /useEffect\(\(\) => \{\s*if \(options\.disabled\)\s*return;[\s\S]*?\}, \[url, options\.disabled\]\);/
    );

    if (!mountEffect || mountEffect[0].includes("refreshShareIntent();")) {
      throw new Error("El efecto inicial del hook no tiene el estado esperado.");
    }

    return source;
  }

  const mountPattern =
    /useEffect\(\(\) => \{\s*if \(options\.disabled\)\s*return;\s*options\.debug &&\s*console\.debug\("useShareIntent\[mount\]", getScheme\(options\), options\);\s*refreshShareIntent\(\);\s*\}, \[url, options\.disabled\]\);/;

  const matches = source.match(mountPattern);
  if (!matches || matches.length !== 1) {
    throw new Error(
      "No se reconoce exactamente el efecto inicial de useShareIntent."
    );
  }

  let updated = source.replace(
    mountPattern,
    (block) => block.replace(/\s*refreshShareIntent\(\);/, "")
  );

  const readyMatches = updated.match(/setIsReady\(true\);/g) || [];
  if (readyMatches.length !== 1) {
    throw new Error(
      "No se reconoce exactamente una llamada setIsReady(true)."
    );
  }

  const onChangeIndex = updated.indexOf('addListener("onChange"');
  const onErrorIndex = updated.indexOf('addListener("onError"');
  const readyIndex = updated.indexOf("setIsReady(true);");

  if (
    onChangeIndex < 0 ||
    onErrorIndex < 0 ||
    readyIndex < onChangeIndex ||
    readyIndex < onErrorIndex
  ) {
    throw new Error(
      "Los listeners no están instalados antes de setIsReady(true)."
    );
  }

  updated = updated.replace(
    "setIsReady(true);",
    "setIsReady(true);\n        // LPD_SHARE_INTENT_LISTENER_FIRST\n        refreshShareIntent();"
  );

  const markerIndex = updated.indexOf(marker);
  const refreshIndex = updated.indexOf("refreshShareIntent();", markerIndex);

  if (
    markerIndex < 0 ||
    refreshIndex < markerIndex ||
    refreshIndex - markerIndex > 160
  ) {
    throw new Error("No se pudo validar el orden listener-first.");
  }

  const finalMount = updated.match(
    /useEffect\(\(\) => \{\s*if \(options\.disabled\)\s*return;[\s\S]*?\}, \[url, options\.disabled\]\);/
  );

  if (!finalMount || finalMount[0].includes("refreshShareIntent();")) {
    throw new Error("El efecto de montaje todavía recupera la intención prematuramente.");
  }

  return updated;
}

module.exports = function withSafeShareIntent(config) {
  // Puerta de la intrusa en la MainActivity generada, antes de
  // super.onCreate: es el único punto anterior a la superficie
  // React. El resto del parche (módulo + hook) va en el dangerous
  // mod de abajo, sobre node_modules/expo-share-intent.
  config = withMainActivity(config, (config) => {
    if (config.modResults.language !== "kt") {
      throw new Error(
        "MainActivity no es Kotlin (" + config.modResults.language +
        "); la puerta de la intrusa no se puede aplicar."
      );
    }
    const original = config.modResults.contents;
    config.modResults.contents = applyMainActivityGatePatch(original);
    console.log(
      config.modResults.contents === original
        ? "[LPD] Puerta de la intrusa en MainActivity ya estaba aplicada"
        : "[LPD] Puerta de la intrusa en MainActivity aplicada"
    );
    return config;
  });

  return withDangerousMod(config, [
    "android",
    async (config) => {
      const projectRoot = config.modRequest.projectRoot;
      const target = path.join(
        projectRoot,
        "node_modules",
        "expo-share-intent",
        "android",
        "src",
        "main",
        "java",
        "expo",
        "modules",
        "shareintent",
        "ExpoShareIntentModule.kt"
      );

      if (!fs.existsSync(target)) {
        throw new Error("No se encuentra ExpoShareIntentModule.kt: " + target);
      }

      const hookTarget = path.join(
        projectRoot,
        "node_modules",
        "expo-share-intent",
        "build",
        "useShareIntent.js"
      );

      if (!fs.existsSync(hookTarget)) {
        throw new Error("No se encuentra useShareIntent.js compilado: " + hookTarget);
      }

      // Leer y validar ambos archivos antes de escribir ninguno.
      const kotlinOriginal = fs.readFileSync(target, "utf8");
      const hookOriginal = fs.readFileSync(hookTarget, "utf8");

      const kotlinUpdated = applyPatch(kotlinOriginal);
      assertBalancedKotlinBraces(kotlinUpdated);
      const hookUpdated = applyListenerPatch(hookOriginal);

      // Preparar todos los temporales antes de sustituir archivos.
      const writes = [
        { target, original: kotlinOriginal, updated: kotlinUpdated },
        { target: hookTarget, original: hookOriginal, updated: hookUpdated },
      ].filter((item) => item.updated !== item.original);

      const staged = [];
      const committed = [];
      const transactionId = `${process.pid}-${Date.now()}`;

      try {
        // Primera fase: preparar todos los temporales.
        for (let index = 0; index < writes.length; index += 1) {
          const item = writes[index];
          const temporary =
            `${item.target}.lpd-tmp-${transactionId}-${index}`;

          const stagedItem = { ...item, temporary };
          staged.push(stagedItem);

          fs.writeFileSync(temporary, item.updated, {
            encoding: "utf8",
            flag: "wx",
          });
        }

        // Segunda fase: sustituir mediante rename atómico.
        for (const item of staged) {
          fs.renameSync(item.temporary, item.target);
          item.temporary = null;
          committed.push(item);
        }
      } catch (error) {
        // Restaurar los archivos sustituidos, en orden inverso.
        for (const item of [...committed].reverse()) {
          const restoreTemporary =
            `${item.target}.lpd-restore-${transactionId}`;

          try {
            fs.writeFileSync(restoreTemporary, item.original, {
              encoding: "utf8",
              flag: "wx",
            });

            fs.renameSync(restoreTemporary, item.target);
          } catch (restoreError) {
            console.error(
              "[LPD] Error restaurando archivo:",
              item.target,
              restoreError
            );

            try {
              if (fs.existsSync(restoreTemporary)) {
                fs.unlinkSync(restoreTemporary);
              }
            } catch (cleanupError) {
              console.error(
                "[LPD] Error limpiando temporal de restauración:",
                restoreTemporary,
                cleanupError
              );
            }
          }
        }

        // Limpiar todos los temporales de preparación restantes.
        for (const item of staged) {
          if (item.temporary && fs.existsSync(item.temporary)) {
            try {
              fs.unlinkSync(item.temporary);
            } catch (cleanupError) {
              console.error(
                "[LPD] Error limpiando temporal:",
                item.temporary,
                cleanupError
              );
            }
          }
        }

        throw error;
      }

      console.log(
        kotlinUpdated === kotlinOriginal
          ? "[LPD] Parche Kotlin ya estaba aplicado"
          : "[LPD] Parche Kotlin aplicado"
      );

      console.log(
        hookUpdated === hookOriginal
          ? "[LPD] Parche listener-first JavaScript ya estaba aplicado"
          : "[LPD] Parche listener-first JavaScript aplicado"
      );

      return config;
    },
  ]);
};
