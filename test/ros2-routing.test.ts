import { test } from "node:test";
import assert from "node:assert/strict";
import { INSTRUCTIONS } from "../src/instructions.js";

// Offline routing check, with no model call: an agent that never lists
// resources sees only the server instructions, so they must name the ROS 2
// skill before the agent searches packages or writes config.

test("the server instructions route ROS 2 requests to the ros2-on-avocado skill", () => {
  const text = INSTRUCTIONS.replace(/\s+/g, " ");
  assert.match(text, /Read `avocado:\/\/skills\/ros2-on-avocado` first/);
  assert.match(text, /ROS 2/);
  assert.match(text, /before you search packages or write config/);
});
