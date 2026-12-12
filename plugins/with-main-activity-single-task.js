const { AndroidConfig, withAndroidManifest } = require("@expo/config-plugins");

/**
 * Pone android:launchMode="singleTask" en MainActivity.
 *
 * Equivale al cambio de la rama fix/android-share-task-forwarding
 * (21518a74), que usaba `android.activityLaunchMode` en app.config.ts.
 * Esa clave no existe en el esquema de Expo SDK 54 (no está en
 * @expo/config-types ni la aplica ningún plugin de prebuild), así que
 * se ignoraba en silencio y LPD seguía abriéndose dentro de la tarea
 * de la app que compartía el CSV (OCR): al pulsar atrás se salía a la
 * interfaz de OCR en vez de volver a ella limpiamente.
 *
 * Con singleTask, Android reutiliza la MainActivity existente (o crea
 * su propia tarea en frío) y entrega el ACTION_SEND por onNewIntent,
 * que es el camino que ya procesa expo-share-intent con el parche de
 * with-safe-share-intent. El reenvío nativo a la tarea original de ese
 * parche queda como defensa por si una actividad no raíz recibiera el
 * intent por otra vía; no se retira para no tocar un flujo probado.
 */
module.exports = function withMainActivitySingleTask(config) {
  return withAndroidManifest(config, (config) => {
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(
      config.modResults
    );

    mainActivity.$["android:launchMode"] = "singleTask";

    return config;
  });
};
