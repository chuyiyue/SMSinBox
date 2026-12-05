import { describe, expect, it } from "vitest";
import {
  classifyProviderError,
  parseActivation,
  parseStatus,
  ProviderError,
  PROVIDER_ORIGIN_ALLOWLIST,
  SET_STATUS,
  statusParamName,
} from "../src/plugins/sms-activation/herosms";
import { validatePurchaseInput as validate } from "../src/plugins/sms-activation/orders";
import { orderStateForProviderError } from "../src/plugins/sms-activation/store";

describe("HeroSMS adapter (verified surface)", () => {
  it("keeps the provider whitelist fixed", () => {
    expect(PROVIDER_ORIGIN_ALLOWLIST).toEqual(["https://hero-sms.com"]);
  });

  it("classifies provider errors from the documented envelopes", () => {
    expect(classifyProviderError({ status: 200, text: '{"title":"BAD_KEY"}', json: { title: "BAD_KEY" } })?.kind).toBe("bad_key");
    expect(classifyProviderError({ status: 200, text: "NO_NUMBERS", json: null })?.kind).toBe("no_numbers");
    expect(classifyProviderError({ status: 429, text: "", json: null })?.kind).toBe("rate_limited");
    expect(classifyProviderError({ status: 503, text: "", json: null })?.kind).toBe("transient");
    expect(classifyProviderError({ status: 400, text: "", json: null })?.kind).toBe("permanent");
    expect(classifyProviderError({ status: 200, text: '{"activationId":1}', json: { activationId: 1 } })).toBeNull();
  });

  it("normalizes an activation object and rejects garbage", () => {
    expect(parseActivation({ activationId: 777, phoneNumber: "79990001122", activationCost: 1.5, currency: 840 }))
      .toEqual({ activationId: "777", phoneNumber: "79990001122", cost: 1.5, currency: 840, countryCode: null });
    expect(parseActivation({ id: "12", phone: "+15550100" })?.activationId).toBe("12");
    expect(parseActivation({})).toBeNull();
    expect(parseActivation({ activationId: "abc", phoneNumber: "x" })).toBeNull();
    expect(parseActivation("nope")).toBeNull();
  });

  it("parses both V2 JSON and legacy text statuses", () => {
    expect(parseStatus({ sms: { code: "1234", text: "code is 1234" } }, "")).toMatchObject({ code: "1234", isFinal: false });
    expect(parseStatus(null, "STATUS_OK:5678")).toMatchObject({ code: "5678", isFinal: true });
    expect(parseStatus(null, "STATUS_CANCEL")).toMatchObject({ isCanceled: true, isFinal: true });
    expect(parseStatus(null, "STATUS_WAIT_CODE")).toMatchObject({ isFinal: false });
    expect(parseStatus(null, "ACCESS_BALANCE:1")).toMatchObject({ isFinal: false });
  });

  it("maps setStatus values from the documented enum", () => {
    expect(SET_STATUS).toEqual({ SMS_SENT: 1, REQUEST_CODE: 3, COMPLETE: 6, CANCEL: 8 });
    expect(statusParamName(6)).toBe("COMPLETE");
    expect(statusParamName(99)).toBeNull();
  });
});

describe("purchase input validation", () => {
  const base = {
    account_id: "11111111-1111-4111-8111-111111111111",
    service: "tg",
    country: 6,
    request_key: "req-abc-12345",
  };

  it("accepts a well-formed request and requires a request_key", () => {
    expect("error" in validate(base)).toBe(false);
    expect("error" in validate({ ...base, request_key: "" })).toBe(true);
    expect("error" in validate({ ...base, service: "BAD SERVICE" })).toBe(true);
    expect("error" in validate({ ...base, country: -1 })).toBe(true);
  });
});

describe("provider error -> order state", () => {
  it("never retries a failed purchase blindly", () => {
    expect(orderStateForProviderError(new ProviderError("no_numbers", "x"))).toBe("failed");
    expect(orderStateForProviderError(new ProviderError("insufficient_funds", "x"))).toBe("failed");
    expect(orderStateForProviderError(new ProviderError("bad_key", "x"))).toBe("failed");
    // Ambiguous outcomes are recorded for reconciliation, not retried.
    expect(orderStateForProviderError(new ProviderError("transient", "x"))).toBe("unknown");
    expect(orderStateForProviderError(new ProviderError("rate_limited", "x"))).toBe("unknown");
  });
});
