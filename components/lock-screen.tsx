import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator } from 'react-native';
import { getPinLockoutRemainingMs, verifyPinCode } from '@/lib/crypto';
import { useColors } from '@/hooks/use-colors';
import MaterialIcons from '@expo/vector-icons/MaterialIcons';

interface LockScreenProps {
  onUnlock: () => void;
}

export function LockScreen({ onUnlock }: LockScreenProps) {
  const colors = useColors();
  const [pin, setPin] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  // Segundos de espera por intentos fallidos (0 = se puede probar).
  const [waitSeconds, setWaitSeconds] = useState(0);

  const refreshWait = useCallback(async () => {
    const remainingMs = await getPinLockoutRemainingMs();
    setWaitSeconds(Math.ceil(remainingMs / 1000));
  }, []);

  useEffect(() => {
    void refreshWait();
  }, [refreshWait]);

  useEffect(() => {
    if (waitSeconds <= 0) return;
    const timer = setTimeout(() => {
      setWaitSeconds((current) => Math.max(0, current - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [waitSeconds]);

  const locked = waitSeconds > 0;

  const handlePinPress = (digit: string) => {
    if (locked) return;
    if (pin.length < 4) {
      setPin(pin + digit);
      setError('');
    }
  };

  const handleBackspace = () => {
    if (locked) return;
    setPin(pin.slice(0, -1));
  };

  const handlePinSubmit = async () => {
    if (locked || loading) return;
    if (pin.length !== 4) {
      setError('El PIN debe tener 4 dígitos');
      return;
    }

    try {
      setLoading(true);
      const isValid = await verifyPinCode(pin);

      if (isValid) {
        onUnlock();
      } else {
        setError('PIN incorrecto');
        setPin('');
        await refreshWait();
      }
    } catch (error) {
      console.error('Error verificando PIN:', error);
      setError('Error al verificar PIN');
    } finally {
      setLoading(false);
    }
  };

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: colors.background,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 20,
      }}
    >
      {/* Encabezado */}
      <View style={{ marginBottom: 40, alignItems: 'center' }}>
        <MaterialIcons name="lock" size={64} color={colors.primary} />
        <Text
          style={{
            fontSize: 24,
            fontWeight: 'bold',
            color: colors.foreground,
            marginTop: 16,
          }}
        >
          Aplicación Bloqueada
        </Text>
        <Text
          style={{
            fontSize: 14,
            color: colors.muted,
            marginTop: 8,
            textAlign: 'center',
          }}
        >
          {'Ingresa tu PIN de 4 dígitos'}
        </Text>
      </View>

      {/* Indicador de PIN */}
      <View
        style={{
          flexDirection: 'row',
          gap: 12,
          marginBottom: 32,
          justifyContent: 'center',
        }}
      >
        {[0, 1, 2, 3].map((index) => (
          <View
            key={index}
            style={{
              width: 50,
              height: 50,
              borderRadius: 25,
              backgroundColor: index < pin.length ? colors.primary : colors.surface,
              borderWidth: 2,
              borderColor: colors.border,
              justifyContent: 'center',
              alignItems: 'center',
            }}
          >
            {index < pin.length && (
              <Text
                style={{
                  fontSize: 24,
                  fontWeight: 'bold',
                  color: 'white',
                }}
              >
                •
              </Text>
            )}
          </View>
        ))}
      </View>

      {locked && (
        <Text
          style={{
            color: colors.error,
            fontSize: 14,
            marginBottom: 16,
            textAlign: 'center',
          }}
        >
          {`Demasiados intentos. Espera ${waitSeconds} s para reintentar.`}
        </Text>
      )}

      {/* Mensaje de error */}
      {error && (
        <Text
          style={{
            color: colors.error,
            fontSize: 14,
            marginBottom: 16,
            textAlign: 'center',
          }}
        >
          {error}
        </Text>
      )}

      {/* Teclado numérico */}
      <View
        style={{
          width: '100%',
          maxWidth: 300,
        }}
      >
        {/* Fila 1 */}
        <View style={{ flexDirection: 'row', gap: 12, marginBottom: 12 }}>
          {[1, 2, 3].map((num) => (
            <TouchableOpacity
              key={num}
              onPress={() => handlePinPress(num.toString())}
              disabled={loading || locked || pin.length >= 4}
              style={{
                flex: 1,
                aspectRatio: 1,
                borderRadius: 12,
                backgroundColor: colors.surface,
                borderWidth: 2,
                borderColor: colors.border,
                justifyContent: 'center',
                alignItems: 'center',
                opacity: loading || locked || pin.length >= 4 ? 0.5 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 28,
                  fontWeight: 'bold',
                  color: colors.foreground,
                }}
              >
                {num}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* Fila 2 */}
        <View style={{ flexDirection: 'row', gap: 12, marginBottom: 12 }}>
          {[4, 5, 6].map((num) => (
            <TouchableOpacity
              key={num}
              onPress={() => handlePinPress(num.toString())}
              disabled={loading || locked || pin.length >= 4}
              style={{
                flex: 1,
                aspectRatio: 1,
                borderRadius: 12,
                backgroundColor: colors.surface,
                borderWidth: 2,
                borderColor: colors.border,
                justifyContent: 'center',
                alignItems: 'center',
                opacity: loading || locked || pin.length >= 4 ? 0.5 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 28,
                  fontWeight: 'bold',
                  color: colors.foreground,
                }}
              >
                {num}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* Fila 3 */}
        <View style={{ flexDirection: 'row', gap: 12, marginBottom: 12 }}>
          {[7, 8, 9].map((num) => (
            <TouchableOpacity
              key={num}
              onPress={() => handlePinPress(num.toString())}
              disabled={loading || locked || pin.length >= 4}
              style={{
                flex: 1,
                aspectRatio: 1,
                borderRadius: 12,
                backgroundColor: colors.surface,
                borderWidth: 2,
                borderColor: colors.border,
                justifyContent: 'center',
                alignItems: 'center',
                opacity: loading || locked || pin.length >= 4 ? 0.5 : 1,
              }}
            >
              <Text
                style={{
                  fontSize: 28,
                  fontWeight: 'bold',
                  color: colors.foreground,
                }}
              >
                {num}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* Fila 4: Backspace, 0, Enter */}
        <View style={{ flexDirection: 'row', gap: 12 }}>
          <TouchableOpacity
            onPress={handleBackspace}
            disabled={loading || locked || pin.length === 0}
            style={{
              flex: 1,
              aspectRatio: 1,
              borderRadius: 12,
              backgroundColor: colors.surface,
              borderWidth: 2,
              borderColor: colors.border,
              justifyContent: 'center',
              alignItems: 'center',
              opacity: loading || locked || pin.length === 0 ? 0.5 : 1,
            }}
          >
            <MaterialIcons name="backspace" size={28} color={colors.foreground} />
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => handlePinPress('0')}
            disabled={loading || locked || pin.length >= 4}
            style={{
              flex: 1,
              aspectRatio: 1,
              borderRadius: 12,
              backgroundColor: colors.surface,
              borderWidth: 2,
              borderColor: colors.border,
              justifyContent: 'center',
              alignItems: 'center',
              opacity: loading || locked || pin.length >= 4 ? 0.5 : 1,
            }}
          >
            <Text
              style={{
                fontSize: 28,
                fontWeight: 'bold',
                color: colors.foreground,
              }}
            >
              0
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={handlePinSubmit}
            disabled={loading || locked || pin.length !== 4}
            style={{
              flex: 1,
              aspectRatio: 1,
              borderRadius: 12,
              backgroundColor: colors.primary,
              justifyContent: 'center',
              alignItems: 'center',
              opacity: loading || locked || pin.length !== 4 ? 0.5 : 1,
            }}
          >
            {loading ? (
              <ActivityIndicator color="white" />
            ) : (
              <MaterialIcons name="check" size={28} color="white" />
            )}
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}
