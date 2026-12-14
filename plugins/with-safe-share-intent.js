const fs = require("fs");
const path = require("path");
const {
  withAndroidManifest,
  withAndroidStyles,
  withDangerousMod,
} = require("@expo/config-plugins");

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


// Actividad trampolín de share-intent (2026-12-14, solución
// definitiva tras vídeo+bugreports). El selector de compartir
// entrega ACTION_SEND dentro de la tarea de la app emisora, sin
// FLAG_ACTIVITY_NEW_TASK (con NEW_DOCUMENT|MULTIPLE_TASK|
// FORWARD_RESULT). Si el filtro SEND vive en MainActivity, Android
// crea una segunda MainActivity intrusa DENTRO de la tarea ajena
// pese a launchMode singleTask, y al montar React contamina el
// contenedor global de navegación de expo-router: diálogos
// duplicados (mismo estado pintado por dos raíces), mapa muerto
// tras importar en caliente y atrás revelando la emisora.
//
// No hay punto seguro dentro de MainActivity para interceptar a la
// intrusa, probado en dispositivo en ambos sentidos:
// - finish() sin super.onCreate() crashea siempre
//   (SuperNotCalledException: Android exige super.onCreate()).
// - super.onCreate()+finish() llega tarde: en Expo SDK 57/RN 0.86
//   toda la superficie React se monta dentro de super.onCreate()
//   (ReactDelegate.loadApp crea la superficie, la registra en
//   ReactHost, setContentView y los listeners, incluido el de
//   expo-share-intent, arman el singleton). El daño ya está hecho
//   antes del finish().
//
// La solución es que MainActivity no reciba nunca el SEND: el
// filtro se mueve (no se copia) a ShareTrampolineActivity, una
// actividad plana sin React generada por este plugin. La trampolín
// nace en la tarea emisora, valida acción/tipo, reenvía una copia
// explícita a MainActivity con NEW_TASK|CLEAR_TOP|SINGLE_TOP y se
// cierra sin pintar nada:
// - En frío (destino cerrada, caso principal): NEW_TASK crea la
//   tarea propia con MainActivity de raíz; el listener de
//   expo-share-intent arma el singleton una vez y JS lo lee con
//   getShareIntent. Diálogo a la primera, sin segunda superficie.
// - En caliente: NEW_TASK busca la tarea por afinidad/raíz (la
//   emisora no es candidata aunque contenga a la trampolín; la
//   propia sí), CLEAR_TOP actúa dentro de esa tarea y
//   SINGLE_TOP/singleTask hacen que la raíz superviviente reciba
//   onNewIntent sin recrearse: un único forward, un diálogo, y el
//   mapa sigue vivo porque nunca hubo segunda raíz React.
// Fuera NEW_DOCUMENT|MULTIPLE_TASK|FORWARD_RESULT|PREVIOUS_IS_TOP,
// que ataban la entrega a la tarea emisora. Fuera también
// EXCLUDE_FROM_RECENTS|NO_HISTORY: Android añade
// FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS al intent entregado a la
// trampolín por su excludeFromRecents de manifiesto, y copiar ese
// intent sin quitarlo envenenaba la tarea de MainActivity creada
// por el reenvío en frío: quedaba excluida de Recientes y al
// volver atrás (moveTaskToBack) la app desaparecía en vez de
// quedar abierta con su estado. La trampolín sigue excluida y
// sin historial por manifiesto; MainActivity no hereda eso.
//
// Permiso de lectura del CSV: la copia Intent(intent) conserva
// data, type, extras (EXTRA_STREAM) y ClipData; se añade
// FLAG_GRANT_READ_URI_PERMISSION (cubre data y ClipData) y además
// grantUriPermission explícito al paquete propio para data y
// EXTRA_STREAM (el flag no cubre el Uri del extra). El permiso
// original del selector es por paquete, así que la raíz ya lo
// tiene; el grant explícito lo deja asegurado tras el salto.
//
// Manifiesto de la trampolín: exported, launchMode standard,
// taskAffinity propia distinta de la de MainActivity,
// excludeFromRecents y noHistory (Recientes muestra una sola
// tarea, la de MainActivity; atrás nunca revela la trampolín),
// tema translúcido sin preview y label/icono de la app, para que
// el selector muestre una sola entrada idéntica a la de antes.
// expo-share-intent va con disableAndroid:true en app.config.ts
// (verificado en 8.0.1: salta sus filtros y atributos de
// MainActivity sin desactivar el módulo nativo, que entra por
// autolinking); los tipos MIME llegan como prop de este plugin.
const TRAMPOLINE_ACTIVITY_NAME = ".ShareTrampolineActivity";
const TRAMPOLINE_STYLE_NAME = "Theme.LPD.ShareTrampoline";
const DEFAULT_CSV_MIME_TYPES = [
  "text/csv",
  "application/csv",
  "application/vnd.ms-excel",
  "text/comma-separated-values",
];

function resolveCsvMimeTypes(props) {
  const mimeTypes =
    props && Array.isArray(props.androidIntentFilters)
      ? props.androidIntentFilters
      : DEFAULT_CSV_MIME_TYPES;
  if (
    mimeTypes.length === 0 ||
    mimeTypes.some((mimeType) => typeof mimeType !== "string" || !mimeType)
  ) {
    throw new Error(
      "with-safe-share-intent: androidIntentFilters debe ser una lista no vacía de tipos MIME."
    );
  }
  return mimeTypes;
}

function buildTrampolineKotlin(androidPackage, mimeTypes) {
  const mimeTypeSet = mimeTypes
    .map((mimeType) => '"' + mimeType.toLowerCase() + '"')
    .join(", ");
  return `package ${androidPackage}

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log
import java.util.Locale

// LPD_SHARE_TRAMPOLINE_20261214
// Actividad trampolín de share-intent, generada por
// plugins/with-safe-share-intent.js. No editar a mano: prebuild la
// regenera en cada build.
//
// El selector de Android entrega ACTION_SEND dentro de la tarea de
// la app emisora, sin FLAG_ACTIVITY_NEW_TASK. Si el filtro SEND
// viviera en MainActivity, Android crearía una segunda
// MainActivity intrusa en la tarea ajena pese a singleTask, y al
// montar React contaminaría el contenedor global de navegación de
// expo-router (diálogos duplicados, mapa muerto tras importar en
// caliente, atrás revelando la emisora). Interceptarla dentro de
// MainActivity no es viable: sin super.onCreate() el proceso
// crashea (SuperNotCalledException) y con super.onCreate() la
// superficie React ya se montó dentro de la llamada.
//
// Esta actividad es plana (android.app.Activity, sin React):
// recibe el SEND en la tarea emisora, reenvía una copia explícita
// a MainActivity con NEW_TASK|CLEAR_TOP|SINGLE_TOP —en frío crea
// la tarea propia y el listener de expo-share-intent arma el
// singleton una vez; en caliente la raíz superviviente singleTask
// recibe onNewIntent— y se cierra sin pintar nada. MainActivity
// no declara filtro SEND, así que ninguna MainActivity puede
// nacer en tarea ajena por esta vía.
class ShareTrampolineActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        try {
            forwardShareIntent(intent)
        } catch (error: Exception) {
            Log.e(
                TAG,
                "trampolin decision=fallo-inesperado taskId=" + taskId +
                    " action=" + intent?.action + " type=" + intent?.type,
                error
            )
        } finally {
            // Entregado, rechazado o fallido: la trampolín nunca
            // sobrevive ni pinta; atrás no la revela.
            finish()
        }
    }

    private fun forwardShareIntent(received: Intent?) {
        val action = received?.action
        val type = received?.type?.lowercase(Locale.ROOT)
        if (
            received == null ||
            action != Intent.ACTION_SEND ||
            type == null ||
            !CSV_MIME_TYPES.contains(type)
        ) {
            Log.w(
                TAG,
                "trampolin decision=rechazado taskId=" + taskId +
                    " action=" + action + " type=" + received?.type
            )
            return
        }
        Log.i(
            TAG,
            "trampolin decision=recibido taskId=" + taskId +
                " isTaskRoot=" + isTaskRoot + " action=" + action +
                " type=" + received.type + " flags=" + received.flags
        )
        try {
            // La copia conserva data, type, extras (EXTRA_STREAM)
            // y ClipData. Fuera los flags que atan la entrega a la
            // tarea emisora y fuera EXCLUDE_FROM_RECENTS|NO_HISTORY:
            // Android añade EXCLUDE_FROM_RECENTS al intent de esta
            // trampolín por su manifiesto, y si viajara en la copia
            // la tarea de MainActivity creada en frío quedaría
            // excluida de Recientes y desaparecería al volver
            // atrás. Dentro NEW_TASK|CLEAR_TOP|SINGLE_TOP para
            // aterrizar en la tarea propia o en su raíz
            // superviviente, y GRANT_READ para que el permiso de
            // lectura del CSV viaje con el reenvío.
            val forwarded = Intent(received).apply {
                component = ComponentName(
                    this@ShareTrampolineActivity,
                    MainActivity::class.java
                )
                selector = null
                flags = (
                    flags and (
                        Intent.FLAG_ACTIVITY_NEW_DOCUMENT or
                            Intent.FLAG_ACTIVITY_MULTIPLE_TASK or
                            Intent.FLAG_ACTIVITY_FORWARD_RESULT or
                            Intent.FLAG_ACTIVITY_PREVIOUS_IS_TOP or
                            Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS or
                            Intent.FLAG_ACTIVITY_NO_HISTORY
                        ).inv()
                    ) or Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_GRANT_READ_URI_PERMISSION
            }
            grantReadPermission(received)
            startActivity(forwarded)
            Log.i(TAG, "trampolin decision=entregado-a-main taskId=" + taskId)
        } catch (error: Exception) {
            Log.e(
                TAG,
                "trampolin decision=fallo-entregar-a-main taskId=" + taskId +
                    " action=" + action + " type=" + received.type,
                error
            )
        }
    }

    private fun grantReadPermission(received: Intent) {
        // El flag GRANT_READ del intent reenviado cubre data y
        // ClipData, no el Uri de EXTRA_STREAM: grant explícito al
        // paquete propio para data y EXTRA_STREAM. El permiso
        // original del selector es por paquete, así que la raíz
        // ya lo tiene; esto lo deja asegurado tras el salto entre
        // tareas.
        try {
            val streamExtra = try {
                received.extras?.get(Intent.EXTRA_STREAM)
            } catch (error: Exception) {
                null
            }
            val urisToGrant = mutableListOf<Uri>()
            received.data?.let { urisToGrant.add(it) }
            (streamExtra as? Uri)?.let { urisToGrant.add(it) }
            (streamExtra as? ArrayList<*>)?.forEach { item ->
                (item as? Uri)?.let { urisToGrant.add(it) }
            }
            for (uriToGrant in urisToGrant) {
                try {
                    grantUriPermission(
                        packageName,
                        uriToGrant,
                        Intent.FLAG_GRANT_READ_URI_PERMISSION
                    )
                } catch (error: Exception) {
                    Log.w(
                        TAG,
                        "trampolin grantUriPermission al paquete propio fallo taskId=" + taskId,
                        error
                    )
                }
            }
        } catch (error: Exception) {
            Log.w(
                TAG,
                "trampolin no se pudo asegurar el permiso de lectura del CSV taskId=" + taskId,
                error
            )
        }
    }

    companion object {
        private const val TAG = "LPDShareIntent"
        private val CSV_MIME_TYPES = setOf(${mimeTypeSet})
    }
}
`;
}

function intentFilterActions(intentFilter) {
  return (intentFilter.action || []).map(
    (action) => action.$ && action.$["android:name"]
  );
}

// Mueve el filtro SEND de MainActivity a la trampolín: retira de
// MainActivity cualquier filtro SEND/SEND_MULTIPLE que pudiera
// quedar (p. ej. un android/ generado antes de disableAndroid) y
// deja la trampolín como única actividad con SEND, con el label y
// el icono de la app para que el selector muestre una sola
// entrada idéntica a la de antes. MAIN/LAUNCHER y los VIEW de
// deep-link de MainActivity no se tocan.
function applyTrampolineManifest(androidManifest, androidPackage, mimeTypes) {
  const application =
    androidManifest.manifest &&
    Array.isArray(androidManifest.manifest.application)
      ? androidManifest.manifest.application[0]
      : null;
  if (!application) {
    throw new Error(
      "with-safe-share-intent: no se encuentra <application> en el manifiesto."
    );
  }
  if (!Array.isArray(application.activity)) {
    application.activity = [];
  }

  const mainActivity = application.activity.find(
    (activity) => activity.$ && activity.$["android:name"] === ".MainActivity"
  );
  if (!mainActivity) {
    throw new Error(
      "with-safe-share-intent: no se encuentra .MainActivity en el manifiesto."
    );
  }

  // MainActivity es la app normal: su tarea queda en Recientes
  // con su estado al volver atrás. Explícito en el manifiesto
  // para que ningún otro plugin le deje los atributos de la
  // trampolín (excludeFromRecents/noHistory son solo de ella).
  mainActivity.$["android:excludeFromRecents"] = "false";
  mainActivity.$["android:noHistory"] = "false";
  mainActivity.$["android:autoRemoveFromRecents"] = "false";

  let removedFromMain = 0;
  if (Array.isArray(mainActivity["intent-filter"])) {
    mainActivity["intent-filter"] = mainActivity["intent-filter"].filter(
      (intentFilter) => {
        const actions = intentFilterActions(intentFilter);
        const isShare =
          actions.includes("android.intent.action.SEND") ||
          actions.includes("android.intent.action.SEND_MULTIPLE");
        if (isShare) {
          removedFromMain += 1;
        }
        return !isShare;
      }
    );
  }
  if (removedFromMain > 0) {
    console.log(
      "[LPD] Filtros SEND retirados de MainActivity: " + removedFromMain
    );
  }

  // Idempotente: una trampolín de un prebuild anterior se
  // sustituye, nunca se duplica.
  application.activity = application.activity.filter(
    (activity) =>
      !activity.$ || activity.$["android:name"] !== TRAMPOLINE_ACTIVITY_NAME
  );

  application.activity.push({
    $: {
      "android:name": TRAMPOLINE_ACTIVITY_NAME,
      "android:label": "@string/app_name",
      "android:icon": "@mipmap/ic_launcher",
      "android:exported": "true",
      "android:launchMode": "standard",
      "android:taskAffinity": androidPackage + ".share",
      "android:excludeFromRecents": "true",
      "android:noHistory": "true",
      "android:theme": "@style/" + TRAMPOLINE_STYLE_NAME,
    },
    "intent-filter": [
      {
        action: [{ $: { "android:name": "android.intent.action.SEND" } }],
        category: [
          { $: { "android:name": "android.intent.category.DEFAULT" } },
        ],
        data: mimeTypes.map((mimeType) => ({
          $: { "android:mimeType": mimeType },
        })),
      },
    ],
  });

  // Verificación en el propio mod: SEND solo en la trampolín.
  const sendActivities = application.activity
    .filter((activity) =>
      (activity["intent-filter"] || []).some((intentFilter) =>
        intentFilterActions(intentFilter).includes(
          "android.intent.action.SEND"
        )
      )
    )
    .map((activity) => activity.$["android:name"]);
  if (
    sendActivities.length !== 1 ||
    sendActivities[0] !== TRAMPOLINE_ACTIVITY_NAME
  ) {
    throw new Error(
      "with-safe-share-intent: SEND debe quedar solo en la trampolín; está en: " +
        sendActivities.join(", ")
    );
  }

  return androidManifest;
}

// Tema translúcido sin preview: la trampolín no pinta ventana ni
// deja ver un destello de arranque antes de cerrarse.
function applyTrampolineStyle(styles) {
  if (!styles.resources) {
    styles.resources = {};
  }
  if (!Array.isArray(styles.resources.style)) {
    styles.resources.style = [];
  }
  styles.resources.style = styles.resources.style.filter(
    (style) => !style.$ || style.$.name !== TRAMPOLINE_STYLE_NAME
  );
  styles.resources.style.push({
    $: {
      name: TRAMPOLINE_STYLE_NAME,
      parent: "@android:style/Theme.Translucent.NoTitleBar",
    },
    item: [
      { $: { name: "android:windowDisablePreview" }, _: "true" },
      { $: { name: "android:windowNoTitle" }, _: "true" },
      {
        $: { name: "android:windowBackground" },
        _: "@android:color/transparent",
      },
      { $: { name: "android:windowIsTranslucent" }, _: "true" },
    ],
  });
  return styles;
}

// La redirección dentro del módulo share-intent queda inalcanzable
// con la trampolín (el SEND nunca llega a una MainActivity en
// tarea ajena; a MainActivity solo entra ya en su tarea, en frío
// como raíz o en caliente por onNewIntent) y se retira: ni
// relanzamiento desde handleShareIntent, ni proceso en sitio, ni
// clasificación por la actividad actual. El módulo solo emite en
// la raíz. Se reconocen el bloque limpio de 8.0.1, el proceso en
// sitio, la redirección con AppTask y el relanzamiento de
// 2026-12-13; todos se sustituyen por el marcador de retirada.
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
    // Migración del comentario de la puerta (2026-12-14) al de la
    // trampolín, para que no quede código ni texto de la puerta.
    source = source.replace(
      new RegExp(
        "// " + MODULE_REDIRECT_REMOVED_MARKER + ": [^\\n]*\\n" +
          "            // [^\\n]*\\n" +
          "            // [^\\n]*\\n" +
          "            // la actividad actual\\."
      ),
      "// " + MODULE_REDIRECT_REMOVED_MARKER + ": el SEND lo\n" +
        "            // recibe la trampolín y reenvía a MainActivity ya en su\n" +
        "            // tarea; aquí solo emite la raíz, sin clasificar por\n" +
        "            // la actividad actual."
    );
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
      indent + "// " + MODULE_REDIRECT_REMOVED_MARKER + ": el SEND lo\n" +
      indent + "// recibe la trampolín y reenvía a MainActivity ya en su\n" +
      indent + "// tarea; aquí solo emite la raíz, sin clasificar por\n" +
      indent + "// la actividad actual.",
    "retirada de la redirección del módulo"
  );
}

// getShareIntent limpiaba el singleton tras handleShareIntent sin
// mirar si seguía siendo el mismo objeto. En frío, la raíz creada
// por el reenvío de la trampolín arma el singleton en onCreate con
// el intent reenviado; una limpieza tardía de otro objeto lo
// borraría y el CSV se perdería. Solo se limpia por identidad.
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
  // en los logs de emisión/consumo. moveTaskToBack solo registra
  // si es raíz en su log (retorno en un atrás, no es la
  // redirección) y nunca hace finish().
  const forbidden = [
    "LPD_INTRUDER_GATE",
    "puerta-intrusa",
    "gateIntent",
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
// montado en la intrusa, y que interceptar en MainActivity no es
// viable (sin super.onCreate crashea; con super, React ya montó).
// El SEND lo recibe ahora la trampolín sin React y lo reenvía a
// MainActivity ya en su tarea; el módulo solo emite en la raíz y
// no clasifica por la actividad actual.
// Retorno en un atrás tras importar: nunca finish(). Con la
// trampolín MainActivity es raíz de su propia tarea (en frío la
// crea el reenvío, en caliente es la superviviente), así que
// moveTaskToBack(true) mueve la tarea al fondo, revela la app
// emisora y LPD queda abierta en Recientes con su estado. La
// rama anterior hacía finish() si la actividad no era raíz
// (pensada para la intrusa en tarea ajena, ya imposible sin
// filtro SEND en MainActivity) y consumía la instancia: la app
// desaparecía al volver atrás.
const MOVE_TASK_TO_BACK_SIMPLE_BLOCK = `        // LPD_MOVE_TASK_TO_BACK
        Function("moveTaskToBack") {
            instance?.currentActivity?.moveTaskToBack(true) ?: false
        }`;

const MOVE_TASK_TO_BACK_FINISH_BLOCK = `        // LPD_MOVE_TASK_TO_BACK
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

const MOVE_TASK_TO_BACK_BLOCK = `        // LPD_MOVE_TASK_TO_BACK
        Function("moveTaskToBack") {
            val activity = instance?.currentActivity
            if (activity == null) {
                Log.w("LPDShareIntent", "moveTaskToBack sin actividad actual")
                false
            } else {
                val moved = activity.moveTaskToBack(true)
                Log.i("LPDShareIntent", "moveTaskToBack taskId=" + activity.taskId + " raiz=" + activity.isTaskRoot + " resultado=" + moved)
                moved
            }
        }`;

// Migra cualquier bloque moveTaskToBack anterior al actual.
// Sin bloque (módulo limpio) no toca nada: lo inserta el paso 8
// de applyForensicPatch tras clearShareIntent.
function applyMoveTaskToBackPatch(result) {
  if (result.includes(MOVE_TASK_TO_BACK_BLOCK)) {
    return result;
  }
  for (const oldBlock of [
    MOVE_TASK_TO_BACK_FINISH_BLOCK,
    MOVE_TASK_TO_BACK_SIMPLE_BLOCK,
  ]) {
    const matches = countText(result, oldBlock);
    if (matches === 1) {
      return result.replace(oldBlock, MOVE_TASK_TO_BACK_BLOCK);
    }
    if (matches > 1) {
      throw new Error(
        "Se esperaba exactamente un bloque moveTaskToBack; encontrados: " +
          matches
      );
    }
  }
  if (result.includes('Function("moveTaskToBack")')) {
    throw new Error("Bloque moveTaskToBack existente no reconocido.");
  }
  return result;
}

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
    '"moveTaskToBack taskId="',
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
    // El retorno en un atrás nunca consume la instancia.
    "moveTaskToBack no raíz",
    "activity.finish()",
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
    // Migración del retorno en un atrás: fuera la rama finish()
    // de actividad no raíz; moveTaskToBack nunca consume LPD.
    result = applyMoveTaskToBackPatch(result);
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

  // 8. moveTaskToBack: mueve la tarea al fondo y revela la app
  // emisora conservando LPD en Recientes; nunca finish() (ver
  // MOVE_TASK_TO_BACK_BLOCK). Si el módulo limpio no lo trae, se
  // inserta tras clearShareIntent.
  result = applyMoveTaskToBackPatch(result);
  if (!result.includes('Function("moveTaskToBack")')) {
    result = replaceOnce(
      result,
      newClear,
      newClear + "\n\n" + MOVE_TASK_TO_BACK_BLOCK,
      "inserción moveTaskToBack"
    );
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

module.exports = function withSafeShareIntent(config, props) {
  const mimeTypes = resolveCsvMimeTypes(props);
  const androidPackage = config.android && config.android.package;
  if (!androidPackage) {
    throw new Error(
      "with-safe-share-intent: falta android.package en la configuración."
    );
  }

  // Manifiesto: el filtro SEND vive solo en la trampolín (ver el
  // análisis junto a buildTrampolineKotlin). MainActivity conserva
  // MAIN/LAUNCHER, los VIEW de deep-link y singleTask (plugin
  // with-main-activity-single-task).
  config = withAndroidManifest(config, (config) => {
    config.modResults = applyTrampolineManifest(
      config.modResults,
      androidPackage,
      mimeTypes
    );
    console.log(
      "[LPD] Trampolín share-intent en manifiesto (SEND solo en " +
        TRAMPOLINE_ACTIVITY_NAME +
        ")"
    );
    return config;
  });

  config = withAndroidStyles(config, (config) => {
    config.modResults = applyTrampolineStyle(config.modResults);
    return config;
  });

  // El resto va en el dangerous mod de abajo: generar la
  // trampolín Kotlin en el paquete de la app y parchear el módulo
  // + hook de node_modules/expo-share-intent.
  return withDangerousMod(config, [
    "android",
    async (config) => {
      const projectRoot = config.modRequest.projectRoot;

      // Generar la trampolín en el paquete de la app. Se escribe
      // siempre con el mismo contenido (idempotente entre
      // prebuilds) y se verifica que no quede la puerta de la
      // intrusa de un android/ anterior sin --clean: esa puerta
      // crashea en dispositivo y no debe sobrevivir en silencio.
      const packageDir = path.join(
        config.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "java",
        ...androidPackage.split(".")
      );
      const mainActivityPath = path.join(packageDir, "MainActivity.kt");
      if (fs.existsSync(mainActivityPath)) {
        const mainActivitySource = fs.readFileSync(mainActivityPath, "utf8");
        if (mainActivitySource.includes("LPD_INTRUDER_GATE")) {
          throw new Error(
            "MainActivity.kt contiene la puerta de la intrusa retirada " +
              "(crashea en dispositivo). Regenera android/ con " +
              "expo prebuild --clean."
          );
        }
      }
      fs.mkdirSync(packageDir, { recursive: true });
      const trampolinePath = path.join(
        packageDir,
        "ShareTrampolineActivity.kt"
      );
      const trampolineSource = buildTrampolineKotlin(
        androidPackage,
        mimeTypes
      );
      const trampolineExisting = fs.existsSync(trampolinePath)
        ? fs.readFileSync(trampolinePath, "utf8")
        : null;
      if (trampolineExisting !== trampolineSource) {
        fs.writeFileSync(trampolinePath, trampolineSource, "utf8");
      }
      console.log(
        trampolineExisting === trampolineSource
          ? "[LPD] Trampolín share-intent ya estaba generada"
          : "[LPD] Trampolín share-intent generada: " + trampolinePath
      );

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
