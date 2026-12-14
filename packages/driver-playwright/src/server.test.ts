import { describe, it, expect } from "vitest";
import path from "path";
import { resolveRequestPath } from "./server";

describe("resolveRequestPath", () => {
  const root = path.resolve("some-root");

  it("serves files inside the root", () => {
    expect(resolveRequestPath(root, "/a/b.js?x=1")).toBe(path.join(root, "a", "b.js"));
    expect(resolveRequestPath(root, "/")).toBe(path.join(root, "index.html"));
  });

  it.each(["/../secret", "/%2e%2e/secret", "/a/..%2f..%2fsecret", "/..%5c..%5csecret", "/%E0%A4%A"])(
    "never resolves %s to a file outside the root",
    (url) => {
      const file = resolveRequestPath(root, url);
      expect(file === null || file.startsWith(root + path.sep)).toBe(true);
    },
  );
});
