import { describe, it, expect } from "vitest";
import { pinLockoutMsForFailedAttempts } from "./pin-lockout";

describe("pinLockoutMsForFailedAttempts", () => {
  it("no penaliza los dos primeros fallos", () => {
    expect(pinLockoutMsForFailedAttempts(0)).toBe(0);
    expect(pinLockoutMsForFailedAttempts(1)).toBe(0);
    expect(pinLockoutMsForFailedAttempts(2)).toBe(0);
  });

  it("crece a partir del tercer fallo y se queda en 15 minutos", () => {
    expect(pinLockoutMsForFailedAttempts(3)).toBe(30_000);
    expect(pinLockoutMsForFailedAttempts(4)).toBe(60_000);
    expect(pinLockoutMsForFailedAttempts(5)).toBe(120_000);
    expect(pinLockoutMsForFailedAttempts(6)).toBe(300_000);
    expect(pinLockoutMsForFailedAttempts(7)).toBe(600_000);
    expect(pinLockoutMsForFailedAttempts(8)).toBe(900_000);
    expect(pinLockoutMsForFailedAttempts(50)).toBe(900_000);
  });
});
