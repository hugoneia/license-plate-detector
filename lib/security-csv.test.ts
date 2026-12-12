import { describe, expect, it } from "vitest";

import {
  decryptPlate,
  encryptPlate,
  isPlateEncrypted,
} from "./crypto-core";
import { validateMasterPassword } from "./security-validation";
const plainPlate = "1234BCD";
const appPassword = "contraseña-app-segura";

describe("security helpers", () => {
  it("distinguishes plaintext plates and encrypted values", () => {
    const encrypted = encryptPlate(plainPlate, appPassword);

    expect(isPlateEncrypted(plainPlate)).toBe(false);
    expect(isPlateEncrypted(encrypted)).toBe(true);
    expect(decryptPlate(encrypted, appPassword)).toBe(plainPlate);
    expect(decryptPlate(encrypted, "contraseña-incorrecta")).toBeNull();
  });

  it("fail-closed: sin contraseña lanza en vez de devolver texto plano", () => {
    expect(() => encryptPlate(plainPlate, "")).toThrow(
      /contraseña maestra/
    );
    expect(() => encryptPlate("", appPassword)).toThrow(/vacía/);
  });

  it("does not double-encrypt an already encrypted plate", () => {
    const encrypted = encryptPlate(plainPlate, appPassword);

    expect(encryptPlate(encrypted, appPassword)).toBe(encrypted);
  });
});

describe("master password validation", () => {
  it("requires at least eight characters", () => {
    expect(validateMasterPassword("short", "short")).toBe(
      "La contraseña maestra debe tener al menos 8 caracteres",
    );
  });

  it("requires the confirmation to match", () => {
    expect(validateMasterPassword("password-segura", "password-distinta")).toBe(
      "Las contraseñas maestras no coinciden",
    );
  });

  it("accepts a matching password of at least eight characters", () => {
    expect(validateMasterPassword("password-segura", "password-segura")).toBeNull();
  });
});
