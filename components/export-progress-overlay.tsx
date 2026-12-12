import {
  ActivityIndicator,
  Modal,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";

import { useColors } from "@/hooks/use-colors";

/**
 * Overlay de exportación en curso: oscurece la pantalla, muestra un
 * spinner animado con el texto "Exportando..." e intercepta todos
 * los toques para que no se pueda tocar otra cosa ni lanzar una
 * segunda exportación encima. El único control activo es Cancelar.
 *
 * Se renderiza en un Modal a pantalla completa (como AppDialogOverlay)
 * y no como vista absoluta dentro de la pantalla: dentro de
 * ScreenContainer el oscurecido quedaba recortado por el safe-area y
 * el padding del contenedor, y el `elevation` necesario para quedar
 * por encima de los hermanos hacía que Android dibujara la sombra del
 * propio fondo translúcido, visible a través de él como rectángulos
 * más oscuros en los laterales. En el Modal el fondo cubre toda la
 * pantalla (status bar y tab bar incluidas) de forma uniforme y no
 * necesita elevation ni zIndex.
 *
 * Mientras el selector de destino del sistema está abierto, este
 * overlay queda detrás de él (el cancelar es entonces el del propio
 * selector); al volver a la app se sigue viendo hasta que la
 * exportación termina, se cancela o actúa la red de seguridad de
 * share-csv (compartir a la propia app).
 */
export function ExportProgressOverlay({
  visible,
  onCancel,
  label = "Exportando...",
}: {
  visible: boolean;
  onCancel: () => void;
  label?: string;
}) {
  const colors = useColors();

  if (!visible) {
    return null;
  }

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onCancel}
    >
      <View
        style={styles.backdrop}
        accessibilityRole="alert"
        accessibilityLabel="Exportación en curso"
        accessibilityLiveRegion="polite"
      >
        <View
          style={[
            styles.card,
            { backgroundColor: colors.background, borderColor: colors.border },
          ]}
        >
          <ActivityIndicator size="large" color={colors.primary} />
          <Text style={[styles.label, { color: colors.foreground }]}>
            {label}
          </Text>
          <Text style={[styles.hint, { color: colors.muted }]}>
            Preparando el archivo CSV. No cierres la aplicación.
          </Text>
          <TouchableOpacity
            onPress={onCancel}
            accessibilityRole="button"
            accessibilityLabel="Cancelar exportación"
            style={[styles.cancelButton, { borderColor: colors.border }]}
            activeOpacity={0.7}
          >
            <Text style={[styles.cancelText, { color: colors.foreground }]}>
              Cancelar
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.45)",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  card: {
    width: "100%",
    maxWidth: 320,
    borderWidth: 1,
    borderRadius: 16,
    paddingVertical: 24,
    paddingHorizontal: 20,
    alignItems: "center",
    gap: 12,
  },
  label: {
    fontSize: 17,
    fontWeight: "600",
    textAlign: "center",
  },
  hint: {
    fontSize: 13,
    textAlign: "center",
  },
  cancelButton: {
    marginTop: 4,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 28,
  },
  cancelText: {
    fontSize: 15,
    fontWeight: "600",
  },
});
