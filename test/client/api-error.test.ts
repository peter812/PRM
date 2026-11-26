import { describe, expect, it } from "vitest";
import { getApiErrorMessage, parseApiError } from "@/lib/api-error";

describe("parseApiError", () => {
  it("parses JSON body with error and code", () => {
    const err = new Error('404: {"error":"Person not found","code":"NOT_FOUND"}');
    expect(parseApiError(err)).toEqual({
      status: 404,
      code: "NOT_FOUND",
      message: "Person not found",
    });
  });

  it("prefers error over message and code in JSON body", () => {
    const err = new Error(
      '400: {"error":"Bad input","message":"Fallback msg","code":"BAD_INPUT"}',
    );
    expect(parseApiError(err)).toEqual({
      status: 400,
      code: "BAD_INPUT",
      message: "Bad input",
    });
  });

  it("falls back to message, then code, then rawBody in JSON body", () => {
    expect(
      parseApiError(new Error('422: {"message":"Validation failed","code":"INVALID"}')),
    ).toEqual({
      status: 422,
      code: "INVALID",
      message: "Validation failed",
    });

    expect(parseApiError(new Error('409: {"code":"CONFLICT"}'))).toEqual({
      status: 409,
      code: "CONFLICT",
      message: "CONFLICT",
    });

    const raw = '{"detail":"something"}';
    expect(parseApiError(new Error(`500: ${raw}`))).toEqual({
      status: 500,
      code: null,
      message: raw,
    });
  });

  it("sets code to null when JSON code is not a string", () => {
    const err = new Error('400: {"error":"Bad","code":123}');
    expect(parseApiError(err)).toEqual({
      status: 400,
      code: null,
      message: "Bad",
    });
  });

  it("handles non-object JSON bodies by returning rawBody", () => {
    expect(parseApiError(new Error('500: ["err1","err2"]'))).toEqual({
      status: 500,
      code: null,
      message: '["err1","err2"]',
    });
    expect(parseApiError(new Error('500: "plain json string"'))).toEqual({
      status: 500,
      code: null,
      message: '"plain json string"',
    });
  });

  it("handles non-JSON and multiline bodies", () => {
    expect(parseApiError(new Error("502: Bad Gateway"))).toEqual({
      status: 502,
      code: null,
      message: "Bad Gateway",
    });

    expect(parseApiError(new Error("500: line 1\nline 2"))).toEqual({
      status: 500,
      code: null,
      message: "line 1\nline 2",
    });
  });

  it("handles plain Error without status prefix", () => {
    const err = new Error("Network request failed");
    expect(parseApiError(err)).toEqual({
      status: null,
      code: null,
      message: "Network request failed",
    });

    const nonThreeDigit = new Error("12: not a status");
    expect(parseApiError(nonThreeDigit)).toEqual({
      status: null,
      code: null,
      message: "12: not a status",
    });
  });

  it("handles string errors and unknown non-Error values", () => {
    expect(parseApiError("401: Unauthorized")).toEqual({
      status: 401,
      code: null,
      message: "Unauthorized",
    });
    expect(parseApiError("plain string")).toEqual({
      status: null,
      code: null,
      message: "plain string",
    });
    expect(parseApiError(null)).toEqual({
      status: null,
      code: null,
      message: "",
    });
    expect(parseApiError(undefined)).toEqual({
      status: null,
      code: null,
      message: "",
    });
    expect(parseApiError({ unexpected: true })).toEqual({
      status: null,
      code: null,
      message: "",
    });
  });
});

describe("getApiErrorMessage", () => {
  it("extracts readable message from API and plain errors", () => {
    expect(
      getApiErrorMessage(new Error('403: {"error":"Forbidden"}')),
    ).toBe("Forbidden");
    expect(getApiErrorMessage(new Error("Something broke"))).toBe("Something broke");
  });

  it("returns fallback when message is empty or unknown", () => {
    expect(getApiErrorMessage(new Error(""))).toBe("An error occurred");
    expect(getApiErrorMessage(new Error("   "))).toBe("An error occurred");
    expect(getApiErrorMessage(null, "Custom fallback")).toBe("Custom fallback");
    expect(getApiErrorMessage(new Error("400: "), "Empty body")).toBe("Empty body");
  });
});
