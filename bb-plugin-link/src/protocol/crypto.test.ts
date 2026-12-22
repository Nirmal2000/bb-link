import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { generateKeyPair, open, seal, SealError } from "./crypto.js";

const bytes = (text: string) => new TextEncoder().encode(text);

test("keys are 32 raw bytes in base64 and differ each time", () => {
  const a = generateKeyPair();
  assert.equal(Buffer.from(a.publicKey, "base64").length, 32);
  assert.equal(Buffer.from(a.privateKey, "base64").length, 32);
  assert.notEqual(a.publicKey, generateKeyPair().publicKey);
});

test("round trip, including empty and binary input", () => {
  const keys = generateKeyPair();
  for (const input of [bytes(""), bytes("API_KEY=héllo\n"), new Uint8Array(randomBytes(1000))]) {
    assert.deepEqual(Buffer.from(open(seal(input, keys.publicKey), keys.privateKey)), Buffer.from(input));
  }
});

test("sealing the same text twice gives different output", () => {
  const { publicKey } = generateKeyPair();
  assert.notEqual(seal(bytes("same"), publicKey), seal(bytes("same"), publicKey));
});

test("the wrong key fails", () => {
  const sealed = seal(bytes("secret"), generateKeyPair().publicKey);
  assert.throws(() => open(sealed, generateKeyPair().privateKey), SealError);
});

test("changing any single byte fails", () => {
  const keys = generateKeyPair();
  const sealed = Buffer.from(seal(bytes("secret"), keys.publicKey), "base64");
  for (let i = 0; i < sealed.length; i++) {
    const altered = Buffer.from(sealed);
    altered[i]! ^= 1;
    assert.throws(() => open(altered.toString("base64"), keys.privateKey), SealError, `byte ${i}`);
  }
});

test("truncated, extended and non-base64 input fails", () => {
  const keys = generateKeyPair();
  const sealed = seal(bytes("secret"), keys.publicKey);
  const raw = Buffer.from(sealed, "base64");
  for (const bad of ["", "AQ==", raw.subarray(0, -1).toString("base64"), Buffer.concat([raw, Buffer.of(0)]).toString("base64"), `${sealed}!`]) {
    assert.throws(() => open(bad, keys.privateKey), SealError);
  }
});

test("bad and all-zero public keys are refused", () => {
  assert.throws(() => seal(bytes("x"), "AAAA"), SealError);
  assert.throws(() => seal(bytes("x"), Buffer.alloc(32).toString("base64")));
});

test("a 5 MB payload survives", () => {
  const keys = generateKeyPair();
  const input = randomBytes(5 * 1024 * 1024);
  assert.ok(input.equals(open(seal(input, keys.publicKey), keys.privateKey)));
});
