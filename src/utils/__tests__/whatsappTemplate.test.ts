import { describe, expect, it } from "vitest";
import { buildTemplateMessage, mapMetaTemplateStatus, templateParamsSchema } from "../whatsappTemplate.js";

const build = (components: unknown, params: object = {}) =>
  buildTemplateMessage({ name: "t", language: "ar", components }, templateParamsSchema.parse(params));
const body = { type: "BODY", text: "Hi" };

describe("buildTemplateMessage", () => {
  it("sends positional body values and renders them in one pass", () => {
    const { payload, renderedText } = build([{ type: "BODY", text: "{{1}} and {{2}}" }], { variables: ["{{2}}", "B"] });
    expect(renderedText).toBe("{{2}} and B");
    expect(payload).toEqual({ name: "t", language: "ar", components: [{ type: "body", parameters: [{ type: "text", text: "{{2}}" }, { type: "text", text: "B" }] }] });
  });

  it("sends named values with parameter_name", () => {
    const { payload, renderedText } = build(
      [{ type: "BODY", text: "Hi {{first_name}}, {{order}} {{first_name}}" }], { variables: ["Sara", "42"] });
    expect(renderedText).toBe("Hi Sara, 42 Sara");
    expect(payload.components[0].parameters).toEqual([
      { type: "text", parameter_name: "first_name", text: "Sara" },
      { type: "text", parameter_name: "order", text: "42" },
    ]);
    expect(() => build([{ type: "BODY", text: "Hi {{first_name}}" }])).toThrow("1");
  });

  it("sends header variables and media, and requires them", () => {
    const text = [{ type: "HEADER", format: "TEXT", text: "Order {{1}}" }, body];
    expect(build(text, { headerVariable: "42" }).payload.components).toEqual([{ type: "header", parameters: [{ type: "text", text: "42" }] }]);
    expect(() => build(text)).toThrow("عنوان");
    const pdf = [{ type: "HEADER", format: "DOCUMENT" }, body];
    expect(build(pdf, { headerMediaUrl: "https://x.com/a.pdf", headerMediaFilename: "a.pdf" }).payload.components).toEqual([
      { type: "header", parameters: [{ type: "document", document: { link: "https://x.com/a.pdf", filename: "a.pdf" } }] }]);
    expect(() => build(pdf)).toThrow("الوسائط");
    expect(() => build([{ type: "HEADER", format: "LOCATION" }, body])).toThrow("LOCATION");
  });

  it("matches button values to the buttons that need them, keeping the real index", () => {
    const parts = [body, { type: "BUTTONS", buttons: [
      { type: "QUICK_REPLY", text: "a" },
      { type: "URL", url: "https://x.com/{{1}}" },
      { type: "URL", url: "https://x.com" },
      { type: "COPY_CODE" },
    ] }];
    expect(build(parts, { buttonVariables: ["p1", "SAVE"] }).payload.components).toEqual([
      { type: "button", sub_type: "url", index: "1", parameters: [{ type: "text", text: "p1" }] },
      { type: "button", sub_type: "copy_code", index: "3", parameters: [{ type: "coupon_code", coupon_code: "SAVE" }] },
    ]);
    expect(() => build(parts, { buttonVariables: ["p1"] })).toThrow("2");
    expect(() => build(parts, { buttonVariables: ["1", "2", "3"] })).toThrow("2");
  });

  it("refuses components it cannot send", () => {
    expect(() => build([body, { type: "CAROUSEL" }])).toThrow("CAROUSEL");
  });

  it("accepts JSON strings from multipart forms and rejects non-https media", () => {
    expect(templateParamsSchema.parse({ variables: '["a","b"]' }).variables).toEqual(["a", "b"]);
    expect(templateParamsSchema.safeParse({ headerMediaUrl: "http://x.com/a.png" }).success).toBe(false);
    expect(templateParamsSchema.safeParse({ variables: "oops" }).success).toBe(false);
  });
});

it.each([["REINSTATED", "APPROVED"], ["DELETED", "DISABLED"], ["in_appeal", "PENDING"], ["FLAGGED", null], ["LOCKED", null], ["UNARCHIVED", null], [undefined, null]])(
  "maps Meta status %s to %s", (event, status) => expect(mapMetaTemplateStatus(event)).toBe(status));
