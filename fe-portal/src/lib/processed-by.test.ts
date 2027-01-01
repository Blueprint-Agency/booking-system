import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, type Api } from "./api";
import { chosenNow, processedByFailure, processorFilterOptions, processorOptions, saveProcessedBy, type ProcessedBy, type Processor } from "./processed-by";

const person = (id: string, over: Partial<Processor> = {}): Processor => ({ id, name: `Name ${id}`, left: false, has_sales: false, ...over });
const staff = [person("a"), person("b", { left: true, has_sales: true }), person("c", { left: true })];
const shown = (options: { value: string; group?: string }[]) => options.map((o) => [o.value, o.group]);

test("FIN-117 a new sale offers its customer first, then the staff there are now", () => {
  const options = processorOptions("Ada", staff);
  assert.deepEqual(shown(options), [["customer", "Customer"], ["a", "Staff"]]);
  assert.equal(options[0]!.label, "Ada");
});

test("FIN-120 a sale already made also offers those who have left, apart, and never Not set", () => {
  assert.deepEqual(shown(processorOptions("Ada", staff, { past: true })), [
    ["customer", "Customer"],
    ["a", "Staff"],
    ["b", "No longer on staff"],
    ["c", "No longer on staff"],
  ]);
});

test("FIN-119 the filter offers Customer, the staff, whoever left and has sales, and Not set", () => {
  assert.deepEqual(shown(processorFilterOptions(staff)), [
    ["customer", undefined],
    ["a", "Staff"],
    ["b", "No longer on staff"],
    ["not_set", "Other"],
  ]);
});

const was: ProcessedBy = { by: "not_set", staff_id: null, name: "Not set", sale: { of: "package", id: "p1" } };

test("FIN-120 the picker opens on what is recorded, and on nothing while nothing is", () => {
  assert.equal(chosenNow(was), "");
  assert.equal(chosenNow({ ...was, by: "customer", name: "Ada" }), "customer");
  assert.equal(chosenNow({ ...was, by: "staff", staff_id: "a", name: "Name a" }), "a");
});

test("FIN-120 a change is sent to the sale's own row, and a customer is answered by name", async () => {
  const sent: unknown[] = [];
  const api = {
    put: async (path: string, body: unknown) => {
      sent.push([path, body]);
      return { processed_by: { ...was, by: "customer", name: "Customer" } };
    },
  } as unknown as Api;
  const now = await saveProcessedBy(api, was, "customer", "Ada");
  assert.deepEqual(sent, [["/portal/admin/finance/sales/package/p1/processed-by", { processed_by: "customer" }]]);
  assert.deepEqual([now.by, now.name], ["customer", "Ada"]);
});

test("FIN-120 a refused change is told in the server's words, never as a status", () => {
  assert.equal(processedByFailure(new ApiError(400, { error: "processed_by_invalid", message: "Because." })), "Because.");
  for (const err of [new ApiError(500, null), new TypeError("Failed to fetch")]) {
    assert.match(processedByFailure(err), /^Couldn’t save/);
  }
});
