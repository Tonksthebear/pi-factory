import { describe, expect, it } from "vitest";
import { PI_FACTORY_VERSION } from "../src/index";

describe("pi-factory bootstrap", () => {
  it("exports the package version", () => {
    expect(PI_FACTORY_VERSION).toBe("0.1.0");
  });
});
