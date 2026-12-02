import process from "node:process";
import { readFixture, validateFixture } from "./fixture-validator.mjs";

const path = process.argv[2];
if (!path) {
  console.error("用法：node src/validate-fixture.mjs <fixture.json>");
  process.exit(2);
}
const errors = validateFixture(readFixture(path));
if (errors.length) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
console.log("资料结构有效");
