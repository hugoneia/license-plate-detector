import { AlertsModalLayer } from "@/components/alerts-overlay";
import { useState, useRef, useEffect } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  Modal,
  Platform,
  KeyboardAvoidingView,
} from "react-native";
import * as Clipboard from "expo-clipboard";
import { MaterialIcons } from "@expo/vector-icons";
import { useColors } from "@/hooks/use-colors";
import { formatCoords, parseCoordinateInput } from "@/lib/format";
import { useAppDialog } from "@/hooks/use-app-dialog";

export interface GPSEditorModalProps {
  visible: boolean;
  currentLatitude: number | null;
  currentLongitude: number | null;
  onClose: () => void;
  // latitude/longitude a null = dejar el registro sin GPS.
  // Devuelve true solo si el guardado se confirmó: el modal no se
  // cierra antes (antes cerraba al instante y un fallo de guardado
  // dejaba al usuario sin el texto que había pegado).
  onSave: (
    latitude: number | null,
    longitude: number | null
  ) => Promise<boolean>;
}

export function GPSEditorModal({
  visible,
  currentLatitude,
  currentLongitude,
  onClose,
  onSave,
}: GPSEditorModalProps) {
  const [coordinates, setCoordinates] = useState("");
  const [saving, setSaving] = useState(false);
  const textInputRef = useRef<TextInput>(null);
  const colors = useColors();
  const { showDialog } = useAppDialog();

  const handleTextInputFocus = () => {
    if (textInputRef.current) {
      // Seleccionar todo el texto
      textInputRef.current.setSelection(0, coordinates.length);
    }
  };

  const pasteCoordinatesFromClipboard = async () => {
    try {
      const clipboardText = await Clipboard.getStringAsync();

      if (!clipboardText || !clipboardText.trim()) {
        showDialog({
          title: "Portapapeles vacío",
          message: "No hay texto disponible en el portapapeles.",
        });
        return;
      }

      setCoordinates(clipboardText.trim());

      // Seleccionar el texto recién pegado después de actualizar el estado.
      setTimeout(() => {
        if (textInputRef.current) {
          textInputRef.current.focus();
          textInputRef.current.setSelection(
            0,
            clipboardText.trim().length
          );
        }
      }, 0);
    } catch (error) {
      console.error(
        "Error al pegar coordenadas desde el portapapeles:",
        error
      );

      showDialog({
          title: "Error",
          message: "No se pudo leer el contenido del portapapeles.",
        });
    }
  };


  // Update coordinates when props change
  useEffect(() => {
    if (visible) {
      if (currentLatitude !== null && currentLongitude !== null) {
        setCoordinates(formatCoords(currentLatitude, currentLongitude, 6, ","));
      } else {
        setCoordinates("");
      }
    }
  }, [visible, currentLatitude, currentLongitude]);

  const handleSave = async () => {
    if (saving) return;
    const parsed = parseCoordinateInput(coordinates);

    if (!parsed) {
      showDialog({
          title: "Error",
          message: "Formato inválido. Usa: lat,lng\nEjemplo: 40.340719,-3.666870\n\nRangos válidos:\nLatitud: -90 a 90\nLongitud: -180 a 180",
        });
      return;
    }

    setSaving(true);
    try {
      const saved = await onSave(parsed.latitude, parsed.longitude);
      if (saved) onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleClearGps = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const saved = await onSave(null, null);
      if (saved) onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    if (currentLatitude !== null && currentLongitude !== null) {
      setCoordinates(formatCoords(currentLatitude, currentLongitude, 6, ","));
    } else {
      setCoordinates("");
    }
    onClose();
  };

  return (
    <Modal visible={visible} transparent animationType="fade">
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={{ flex: 1 }}
      >
        <View className="flex-1 bg-black/50 items-center justify-center p-4">
          <View
          className="w-11/12 rounded-lg p-6 gap-4"
          style={{ backgroundColor: colors.surface }}
        >
          {/* Header */}
          <View className="flex-row items-center justify-between">
            <Text className="text-lg font-bold text-foreground">Editar Coordenadas GPS</Text>
            <TouchableOpacity onPress={handleCancel}>
              <MaterialIcons name="close" size={24} color={colors.foreground} />
            </TouchableOpacity>
          </View>

          {/* Current coordinates display */}
          {currentLatitude !== null && currentLongitude !== null ? (
            <View className="bg-background rounded p-3">
              <Text className="text-xs text-muted mb-1">Coordenadas actuales</Text>
              <Text className="text-sm text-foreground font-semibold">
                {formatCoords(currentLatitude, currentLongitude, 6)}
              </Text>
            </View>
          ) : (
            <View className="bg-background rounded p-3">
              <Text className="text-xs text-muted mb-1">Estado</Text>
              <Text className="text-sm text-foreground font-semibold">
                Esta detección no tiene datos de GPS
              </Text>
            </View>
          )}

          {/* Unified coordinates input */}
          <View className="gap-2">
            <Text className="text-sm font-semibold text-foreground">Coordenadas GPS</Text>
            <Text className="text-xs text-muted">
              Formato: latitud,longitud (separadas por coma). Se normalizan automáticamente comas decimales españolas.
            </Text>
            <View
              className="flex-row items-center rounded"
              style={{
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <TextInput
                ref={textInputRef}
                value={coordinates}
                onChangeText={setCoordinates}
                onFocus={handleTextInputFocus}
                placeholder="Ej: 40.340719,-3.666870"
                placeholderTextColor={colors.muted}
                selectionColor={colors.primary}
                selectionHandleColor={colors.primary}
                keyboardType="decimal-pad"
                className="flex-1 px-3 py-2 text-foreground"
                style={{
                  color: colors.foreground,
                  minWidth: 0,
                }}
              />

              <TouchableOpacity
                onPress={pasteCoordinatesFromClipboard}
                accessibilityRole="button"
                accessibilityLabel="Pegar coordenadas desde el portapapeles"
                accessibilityHint="Sustituye las coordenadas actuales por el texto del portapapeles"
                hitSlop={{
                  top: 8,
                  bottom: 8,
                  left: 8,
                  right: 8,
                }}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                }}
              >
                <MaterialIcons
                  name="content-paste"
                  size={22}
                  color={colors.primary}
                />
              </TouchableOpacity>
            </View>
          </View>

          {/* Format hint */}
          <View className="bg-background rounded p-3">
            <Text className="text-xs text-foreground">
              Puedes copiar coordenadas directamente desde Google Maps
            </Text>
            <Text className="text-xs text-muted mt-2">
              · Latitud: -90 a 90 / Longitud: -180 a 180
            </Text>
          </View>

          {/* Buttons */}
          <View className="flex-row gap-3 pt-2">
            <TouchableOpacity
              onPress={handleCancel}
              disabled={saving}
              className="flex-1 py-3 rounded-lg border border-border items-center"
              style={{ borderColor: colors.border }}
            >
              <Text className="font-semibold text-foreground">Cancelar</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleSave}
              disabled={saving}
              className="flex-1 py-3 rounded-lg items-center"
              style={{ backgroundColor: colors.primary, opacity: saving ? 0.5 : 1 }}
            >
              <Text className="font-semibold text-white">Guardar</Text>
            </TouchableOpacity>
          </View>

          {currentLatitude !== null && currentLongitude !== null && (
            <TouchableOpacity
              onPress={handleClearGps}
              disabled={saving}
              className="items-center py-1"
              accessibilityRole="button"
              accessibilityLabel="Dejar sin GPS"
            >
              <Text className="text-sm font-semibold" style={{ color: colors.primary }}>
                Dejar sin GPS
              </Text>
            </TouchableOpacity>
          )}
          </View>
        </View>
      </KeyboardAvoidingView>
      <AlertsModalLayer />
    </Modal>
  );
}
