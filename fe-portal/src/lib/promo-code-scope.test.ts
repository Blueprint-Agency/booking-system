import { test } from "node:test";
import assert from "node:assert/strict";
import { offSaleProducts, productKey, scopeToSave, type ProductRef } from "./promo-code-scope";

const pass: ProductRef = { product_type: "class_package", product_id: "pass" };
const other: ProductRef = { product_type: "class_package", product_id: "other" };
const archived: ProductRef = { product_type: "pt_package", product_id: "archived" };
const offered = [pass, other];
const ticked = (...refs: ProductRef[]) => new Set(refs.map(productKey));

test("PRM-35 saving a code keeps a product archived since it was picked", () => {
  const named = [pass, archived];
  assert.deepEqual(offSaleProducts(named, offered), [archived]);
  assert.deepEqual(scopeToSave(ticked(pass, archived), named, offered), [pass, archived]);
  assert.deepEqual(scopeToSave(ticked(other, archived), named, offered), [other, archived], "while another is swapped");
});

test("PRM-35 a code whose every product is archived can still be saved", () => {
  assert.deepEqual(scopeToSave(ticked(archived), [archived], offered), [archived]);
});

test("PRM-35 a code with nothing archived saves only what is ticked", () => {
  assert.deepEqual(offSaleProducts([pass], offered), []);
  assert.deepEqual(scopeToSave(ticked(other), [pass], offered), [other]);
  assert.deepEqual(scopeToSave(ticked(), [pass], offered), []);
});
