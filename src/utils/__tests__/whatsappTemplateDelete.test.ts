import { expect, it, vi } from "vitest";

const axiosDelete = vi.hoisted(() => vi.fn());
const axiosGet = vi.hoisted(() => vi.fn());
vi.mock("axios", () => ({ default: { delete: axiosDelete, get: axiosGet } }));
vi.mock("../../env.js", () => ({ default: {} }));
vi.unmock("../whatsapp.js");

import { deleteMetaWhatsAppTemplate, listMetaWhatsAppTemplates } from "../whatsapp.js";

it("asks Meta for rejected_reason and follows every page", async () => {
  axiosGet.mockResolvedValueOnce({ data: { data: [{ id: "1" }], paging: { next: "https://next" } } }).mockResolvedValueOnce({ data: { data: [{ id: "2" }] } });
  expect((await listMetaWhatsAppTemplates("waba-1", { whatsappToken: "secret" })).data.data).toHaveLength(2);
  expect(axiosGet.mock.calls[0]![0]).toContain("rejected_reason");
});

it("sends hsm_id with the name so Meta deletes a single language", async () => {
  await deleteMetaWhatsAppTemplate("waba-1", "welcome", "meta-en", { whatsappToken: "secret" });
  expect(axiosDelete).toHaveBeenCalledWith(
    expect.stringContaining("/waba-1/message_templates"),
    expect.objectContaining({ params: { hsm_id: "meta-en", name: "welcome" } }),
  );
});
