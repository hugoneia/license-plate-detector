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
 * Ojo: singleTask solo no basta en el flujo del selector, que
 * entrega el ACTION_SEND dentro de la tarea emisora sin NEW_TASK:
 * con el filtro SEND en MainActivity creaba una MainActivity
 * intrusa en tarea ajena. La defensa es la actividad trampolín
 * sin React de with-safe-share-intent, que recibe el SEND y lo
 * reenvía a MainActivity con NEW_TASK|CLEAR_TOP|SINGLE_TOP, donde
 * singleTask hace que la raíz superviviente reciba onNewIntent
 * (en frío, NEW_TASK crea la tarea propia con MainActivity de
 * raíz). MainActivity ya no declara filtro SEND.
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
