import {portableTestPath} from './portable-test-paths.ts';
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { claudeInput } from "../src/claude-sdk.ts";
test("Claude receives native image content and a stable explicit message/session identity", () => {
  const root = portableTestPath('Cache/DemoProject/claude-input-test');
  fs.mkdirSync(root, {recursive:true});
  const file = path.join(root, "claude-input-fixture.png");
  fs.writeFileSync(file, Buffer.from([137, 80, 78, 71]));
  const id = randomUUID(),
    sid = randomUUID();
  const input = claudeInput(
    {
      id,
      conversationId: "fixture",
      role: "user",
      text: "Image",
      attachments: [],
      status: "queued",
      nativeTurnId: null,
      createdAt: "",
    },
    [
      {
        id: "file",
        name: "image.png",
        mime: "image/png",
        size: 4,
        sha256: "fixture",
        path: file,
        createdAt: "",
      },
    ],
    sid,
  );
  assert.equal(input.uuid, id);
  assert.equal(input.session_id, sid);
  assert.equal(
    (input.message.content as any)[1].source.media_type,
    "image/png",
  );
  assert.equal(
    (input.message.content as any)[1].source.data,
    Buffer.from([137, 80, 78, 71]).toString("base64"),
  );
});
