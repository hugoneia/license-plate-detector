const { withGradleProperties } = require("@expo/config-plugins");

/**
 * Sube el tamaño máximo de la base de datos de AsyncStorage en Android
 * de 6 MB (defecto) a 50 MB.
 *
 * Mecanismo correcto con @react-native-async-storage/async-storage
 * 2.x: la propiedad de Gradle `AsyncStorage_db_size_in_MB` en
 * android/gradle.properties (la lee config.gradle del paquete y la
 * compila en BuildConfig.AsyncStorage_db_size, que
 * ReactDatabaseSupplier aplica con setMaximumSize). No es un
 * meta-data del AndroidManifest: eso era de versiones antiguas de
 * React Native y hoy se ignoraría.
 *
 * Ojo: esto levanta el techo total de la base de datos, pero no el
 * límite de ~2 MB por valor leído (CursorWindow de Android) de la
 * clave única license_plates. Ese muro solo desaparece con la
 * migración a SQLite (fase posterior); mientras tanto, eliminar el
 * backup oculto que duplicaba el blob (license_plates_backup) libera
 * la mitad del consumo.
 */
const ASYNC_STORAGE_DB_SIZE_MB = "50";

module.exports = function withAsyncStorageSize(config) {
  return withGradleProperties(config, (config) => {
    const existing = config.modResults.find(
      (item) =>
        item.type === "property" && item.key === "AsyncStorage_db_size_in_MB"
    );

    if (existing) {
      existing.value = ASYNC_STORAGE_DB_SIZE_MB;
    } else {
      config.modResults.push({
        type: "property",
        key: "AsyncStorage_db_size_in_MB",
        value: ASYNC_STORAGE_DB_SIZE_MB,
      });
    }

    return config;
  });
};
