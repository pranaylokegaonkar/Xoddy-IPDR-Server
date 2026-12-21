import test from "node:test";
import assert from "node:assert/strict";
import { parsePacket } from "./collector";

const templateId = 300;
const sourceAddress = Buffer.from("20010db8000000000000000000000001", "hex");
const destinationAddress = Buffer.from("20010db8000000000000000000000002", "hex");
const templateFields = [
  [27, 16],
  [28, 16],
  [1, 4],
  [2, 4],
  [7, 2],
  [11, 2],
  [4, 1],
];

function v9Header(): Buffer {
  const header = Buffer.alloc(20);
  header.writeUInt16BE(9, 0);
  header.writeUInt32BE(1_700_000_000, 8);
  header.writeUInt32BE(99, 16);
  return header;
}

function v9TemplatePacket(): Buffer {
  const set = Buffer.alloc(8 + templateFields.length * 4);
  set.writeUInt16BE(0, 0);
  set.writeUInt16BE(set.length, 2);
  set.writeUInt16BE(templateId, 4);
  set.writeUInt16BE(templateFields.length, 6);
  templateFields.forEach(([type, length], index) => {
    set.writeUInt16BE(type!, 8 + index * 4);
    set.writeUInt16BE(length!, 10 + index * 4);
  });
  return Buffer.concat([v9Header(), set]);
}

function v9DataPacket(): Buffer {
  const record = Buffer.alloc(48);
  sourceAddress.copy(record, 0);
  destinationAddress.copy(record, 16);
  record.writeUInt32BE(12_345, 32);
  record.writeUInt32BE(7, 36);
  record.writeUInt16BE(443, 40);
  record.writeUInt16BE(53, 42);
  record.writeUInt8(17, 44);

  const set = Buffer.alloc(4 + record.length);
  set.writeUInt16BE(templateId, 0);
  set.writeUInt16BE(set.length, 2);
  record.copy(set, 4);
  return Buffer.concat([v9Header(), set]);
}

function ipfixHeader(length: number): Buffer {
  const header = Buffer.alloc(16);
  header.writeUInt16BE(10, 0);
  header.writeUInt16BE(length, 2);
  header.writeUInt32BE(1_700_000_000, 4);
  header.writeUInt32BE(99, 12);
  return header;
}

function ipfixTemplatePacket(): Buffer {
  const set = Buffer.alloc(8 + templateFields.length * 4);
  set.writeUInt16BE(2, 0);
  set.writeUInt16BE(set.length, 2);
  set.writeUInt16BE(templateId, 4);
  set.writeUInt16BE(templateFields.length, 6);
  templateFields.forEach(([type, length], index) => {
    set.writeUInt16BE(type!, 8 + index * 4);
    set.writeUInt16BE(length!, 10 + index * 4);
  });
  return Buffer.concat([ipfixHeader(16 + set.length), set]);
}

function ipfixDataPacket(): Buffer {
  const record = Buffer.alloc(48);
  sourceAddress.copy(record, 0);
  destinationAddress.copy(record, 16);
  record.writeUInt32BE(12_345, 32);
  record.writeUInt32BE(7, 36);
  record.writeUInt16BE(443, 40);
  record.writeUInt16BE(53, 42);
  record.writeUInt8(17, 44);

  const set = Buffer.alloc(4 + record.length);
  set.writeUInt16BE(templateId, 0);
  set.writeUInt16BE(set.length, 2);
  record.copy(set, 4);
  return Buffer.concat([ipfixHeader(16 + set.length), set]);
}

test("NetFlow v9 decodes IPv6 template address fields", () => {
  const exporter = "2001:db8::ffff";
  assert.deepEqual(parsePacket(v9TemplatePacket(), exporter), []);
  const [flow] = parsePacket(v9DataPacket(), exporter);
  assert.equal(flow?.srcIp, "2001:db8::1");
  assert.equal(flow?.dstIp, "2001:db8::2");
  assert.equal(flow?.bytes, 12_345);
  assert.equal(flow?.packets, 7);
});

test("IPFIX decodes IPv6 template address fields", () => {
  const exporter = "2001:db8::fffe";
  assert.deepEqual(parsePacket(ipfixTemplatePacket(), exporter), []);
  const [flow] = parsePacket(ipfixDataPacket(), exporter);
  assert.equal(flow?.srcIp, "2001:db8::1");
  assert.equal(flow?.dstIp, "2001:db8::2");
  assert.equal(flow?.bytes, 12_345);
  assert.equal(flow?.packets, 7);
});
