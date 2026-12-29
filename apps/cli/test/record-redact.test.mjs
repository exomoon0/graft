import assert from "node:assert/strict";
import test from "node:test";
import {
  appendRedactionFilter,
  buildFfmpegRedactionFilter,
  parseRedactionRects,
} from "../dist/record-redact.js";

test("parseRedactionRects parses valid x,y,w,h and optional color specs", () => {
  assert.deepEqual(parseRedactionRects(["10,20,100,40", "5,6,50,25:#112233"]), [
    { x: 10, y: 20, width: 100, height: 40 },
    { x: 5, y: 6, width: 50, height: 25, color: "#112233" },
  ]);
});

test("parseRedactionRects rejects invalid dimensions and colors", () => {
  assert.throws(() => parseRedactionRects(["10,20,0,40"]), /width\/height/);
  assert.throws(() => parseRedactionRects(["-1,20,10,40"]), /x\/y/);
  assert.throws(() => parseRedactionRects(["1,2,3"]), /expected x,y,w,h/);
  assert.throws(() => parseRedactionRects(["1,2,3,4:notacolor!"]), /color/);
});

test("buildFfmpegRedactionFilter emits opaque drawbox fill expressions", () => {
  assert.equal(buildFfmpegRedactionFilter([]), "");
  assert.equal(
    buildFfmpegRedactionFilter([
      { x: 10, y: 20, width: 100, height: 40 },
      { x: 0, y: 0, width: 30, height: 15, color: "white" },
    ]),
    "drawbox=x=10:y=20:w=100:h=40:color=black@1:t=fill,drawbox=x=0:y=0:w=30:h=15:color=white@1:t=fill",
  );
});

test("appendRedactionFilter composes safely with existing -vf chains", () => {
  assert.equal(
    appendRedactionFilter("scale=1280:-1", [{ x: 1, y: 2, width: 3, height: 4 }]),
    "scale=1280:-1,drawbox=x=1:y=2:w=3:h=4:color=black@1:t=fill",
  );
  assert.equal(
    appendRedactionFilter(undefined, [{ x: 1, y: 2, width: 3, height: 4 }]),
    "drawbox=x=1:y=2:w=3:h=4:color=black@1:t=fill",
  );
});
