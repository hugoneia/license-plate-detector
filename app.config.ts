// Load environment variables with proper priority (system > .env)
import "./scripts/load-env.js";
import type { ExpoConfig } from "expo/config";


// Stable application identity.
// Keep this independent from the old MANUS-generated identifiers so the app
// can evolve as its own application while preserving the possibility of
// reconnecting to MANUS-related infrastructure in the future.
const appIdentity = {
  appName: "Detector de Matrículas",
  appSlug: "license-plate-detector",
  scheme: "licenseplatedetector",
  bundleId: "com.hugoneia.licenseplatedetector",
};

const env = {
  // App branding - update these values directly (do not use env vars)
  appName: appIdentity.appName,
  appSlug: appIdentity.appSlug,
  scheme: appIdentity.scheme,
  iosBundleId: appIdentity.bundleId,
  androidPackage: appIdentity.bundleId,
};

const config: ExpoConfig = {
  name: env.appName,
  slug: env.appSlug,
  version: "2.2.9",
  orientation: "portrait",
  icon: "./assets/images/icon.png",
  scheme: env.scheme,
  userInterfaceStyle: "automatic",
  ios: {
    supportsTablet: true,
    bundleIdentifier: env.iosBundleId,
    "infoPlist": {
        "ITSAppUsesNonExemptEncryption": false
      }
  },
  android: {
    adaptiveIcon: {
      backgroundColor: "#E6F4FE",
      foregroundImage: "./assets/images/android-icon-foreground.png",
      backgroundImage: "./assets/images/android-icon-background.png",
      monochromeImage: "./assets/images/android-icon-monochrome.png",
    },
    predictiveBackGestureEnabled: false,
    versionCode: 20209,
    package: env.androidPackage,
    // Sin notificaciones ni almacenamiento legacy: los CSV entran por
    // selector de documentos / intent compartido y salen por el
    // selector de compartir, que no necesitan esos permisos. Se
    // bloquean además los que alguna librería pudiera declarar por
    // su cuenta (micrófono y ubicación en segundo plano incluidos:
    // la app solo usa cámara y ubicación en uso).
    blockedPermissions: [
      "android.permission.POST_NOTIFICATIONS",
      "android.permission.READ_EXTERNAL_STORAGE",
      "android.permission.WRITE_EXTERNAL_STORAGE",
      "android.permission.RECORD_AUDIO",
      "android.permission.ACCESS_BACKGROUND_LOCATION",
    ],
    intentFilters: [
      {
        action: "VIEW",
        autoVerify: true,
        data: [
          {
            scheme: env.scheme,
            host: "*",
          },
        ],
        category: ["BROWSABLE", "DEFAULT"],
      },
    ],
  },
  web: {
    bundler: "metro",
    output: "static",
    favicon: "./assets/images/favicon.png",
  },
  plugins: [
    "./plugins/with-primary-color",
    "expo-router",
    // singleTask en MainActivity vía plugin propio: la clave
    // android.activityLaunchMode no existe en Expo (verificado SDK 54; se mantiene el plugin en SDK 57) y se
    // ignoraría (ver plugins/with-main-activity-single-task.js).
    "./plugins/with-main-activity-single-task",
    // AsyncStorage_db_size_in_MB=50 en gradle.properties (techo de la
    // BD de AsyncStorage; ver plugins/with-async-storage-size.js).
    "./plugins/with-async-storage-size",
    // SQLite (Fase 2): capa de datos principal tras la migración
    // desde AsyncStorage. Sin opciones FTS/SQLCipher.
    "expo-sqlite",
    // Share-intent seguro: el filtro SEND CSV vive en una
    // actividad trampolín sin React (ShareTrampolineActivity) que
    // reenvía a MainActivity ya en su tarea; MainActivity no
    // declara SEND, así que el selector nunca crea una segunda
    // MainActivity dentro de la tarea emisora. Los tipos MIME van
    // aquí y el plugin los pone en la trampolín (ver
    // plugins/with-safe-share-intent.js).
    [
      "./plugins/with-safe-share-intent",
      {
        androidIntentFilters: [
          "text/csv",
          "application/csv",
          "application/vnd.ms-excel",
          "text/comma-separated-values",
        ],
      },
    ],
    [
      "expo-share-intent",
      {
        // disableAndroid: expo-share-intent no pone filtros ni
        // atributos en MainActivity (eso lo hace la trampolín);
        // el módulo nativo sigue entrando por autolinking.
        disableAndroid: true,
        disableIOS: true,
      },
    ],
    [
      "expo-camera",
      {
        cameraPermission: "Permitir a $(PRODUCT_NAME) acceder a tu cámara para detectar matrículas",
        // Solo foto para OCR: sin micrófono (expo-camera añade
        // RECORD_AUDIO por defecto si no se desactiva).
        microphonePermission: false,
        recordAudioAndroid: false,
      },
    ],
    [
      "expo-location",
      {
        // Solo en uso: la app no sigue la ubicación en segundo plano.
        locationWhenInUsePermission: "Permitir a $(PRODUCT_NAME) acceder a tu ubicación para geolocalizar las matrículas",
        isAndroidBackgroundLocationEnabled: false,
        isIosBackgroundLocationEnabled: false,
      },
    ],
    [
      "expo-splash-screen",
      {
        image: "./assets/images/splash-icon.png",
        resizeMode: "cover",
        backgroundColor: "#FFFFFF",
        dark: {
          backgroundColor: "#FFFFFF",
        },
      },
    ],
    [
      "expo-build-properties",
      {
        android: {
          buildArchs: ["armeabi-v7a", "arm64-v8a"],
          minSdkVersion: 24,
          compileSdkVersion: 36,
          targetSdkVersion: 36,
        },
      },
    ],
  ],
  extra: {
    cartoApiKey: process.env.CARTO_API_KEY || process.env.EXPO_PUBLIC_CARTO_API_KEY || "",
    eas: {
      projectId: "22d7bff5-3aa9-4ba3-a274-675425cb9a32",
    },
  },
  experiments: {
    typedRoutes: true,
    reactCompiler: true,
  },
};

export default config;
