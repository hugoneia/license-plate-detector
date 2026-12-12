const fs = require("fs");
const path = require("path");
const { withDangerousMod } = require("@expo/config-plugins");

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

const FORENSIC_MARKER = "LPD_INTENT_FORENSIC_20261212";

// Arreglos forenses del intent en caliente (2026-12-12). Causa raíz:
// el intent nativo nunca se consumía. clearShareIntent solo anulaba
// el singleton; activity.intent seguía siendo el ACTION_SEND, así
// que al recrearse la actividad el listener volvía a armar el
// singleton y el refresh de AppState re-emitía el CSV ya importado
// o cancelado -> diálogo duplicado debajo, cuyo backdrop mataba los
// botones de mapa. Además el reenvío a la tarea existente generaba
// un segundo onNewIntent y finish() de la instancia visible; con
// singleTask (ya lo pone expo-share-intent 8.0.1) no hace falta.
function validateForensicPatch(result) {
  const required = [
    FORENSIC_MARKER,
    "LPD_MODULE_LAST_WINS",
    "LPD_NON_ROOT_PROCESS_IN_PLACE",
    "LPD_CLEAR_CONSUMES_INTENT",
    "LPD_MOVE_TASK_TO_BACK",
    "handleShareIntent(intent: Intent, fromNewIntent: Boolean = false)",
    "handleShareIntent(it, fromNewIntent = true)",
    "handleShareIntent(ExpoShareIntentSingleton.intent!!);",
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
    "existingTask",
    "forwardedIntent",
    "LPD_HOT_TASK_FORWARD_TO_EXISTING_TASK",
    "activity.startActivity",
    "Intent.FLAG_ACTIVITY_CLEAR_TOP",
    "handleShareIntent(intent, fromNewIntent = true)",
    "Se conserva el módulo principal existente",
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
  return true;
}

function applyForensicPatch(source) {
  let result = source;

  if (result.includes(FORENSIC_MARKER)) {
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

  // 3. Sin reenvío a la tarea existente ni relanzamiento: si la
  // actividad no es raíz se procesa en sitio. El reenvío generaba
  // un segundo onNewIntent en la tarea original y finish() de la
  // instancia visible; con singleTask la actividad ya es la única.
  const nonRootConditions = [
    "if (!fromNewIntent && activity != null && !activity.isTaskRoot) {",
    "if (activity != null && !activity.isTaskRoot) {",
  ];
  const presentConditions = nonRootConditions.filter(
    (condition) => countText(result, condition) > 0
  );
  if (presentConditions.length !== 1 || countText(result, presentConditions[0]) !== 1) {
    throw new Error(
      "No se reconoce un único bloque de actividad no raíz. Condiciones presentes: " +
        presentConditions.length
    );
  }
  result = replaceKotlinIfBlock(
    result,
    presentConditions[0],
    (indent) =>
      [
        indent + "if (activity != null && !activity.isTaskRoot) {",
        indent + "    // LPD_NON_ROOT_PROCESS_IN_PLACE: sin startActivity ni finish.",
        indent +
          '    Log.w("LPDShareIntent", "Actividad no raíz: se procesa el intent en sitio sin reenviar: taskId=" + activity.taskId + " isTaskRoot=false action=" + intent.action + " type=" + intent.type + " flags=" + intent.flags)',
        indent + "}",
      ].join("\n"),
    "proceso en sitio no raíz"
  );

  // 4. Log discriminante en cada emisión: origen, tarea, raíz,
  // action/type/flags y URI del stream.
  const originLogLines = [
    "            val streamExtra = try { intent.extras?.get(Intent.EXTRA_STREAM) } catch (error: Exception) { null }",
    '            Log.i("LPDShareIntent", "handleShareIntent origen=" + (if (fromNewIntent) "OnNewIntent" else "getShareIntent") + " taskId=" + (activity?.taskId ?: "sin-actividad") + " isTaskRoot=" + (activity?.isTaskRoot ?: "sin-actividad") + " action=" + intent.action + " type=" + intent.type + " flags=" + intent.flags + " stream=" + streamExtra)',
  ].join("\n");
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
            Log.i("LPDShareIntent", "Intent consumido tras emitir: origen=" + origin + " taskId=" + (activity?.taskId ?: "sin-actividad") + " isTaskRoot=" + (activity?.isTaskRoot ?: "sin-actividad"))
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
