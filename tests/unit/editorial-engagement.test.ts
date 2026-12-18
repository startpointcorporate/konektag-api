import { expect, it, vi } from "vitest";
import { createContext } from "../../src/api/http";
import { GET, POST } from "../../src/api/routes/public/editorial-engagement";
const query = vi.hoisted(() => vi.fn());
vi.mock("../../src/infrastructure/database/pool.ts", () => ({
  default: { query },
}));

function send(method: string, suffix = "") {
  const request = new Request(
    "https://example.test/api/public/editorial-engagement?resource=c01&scope=dev&locale=fr" +
      suffix,
    { method, headers: { "x-editorial-event": "1" } },
  );
  return (method === "GET" ? GET : POST)(createContext(request, {}));
}
it("reads zeros without inserting or counting a GET", async () => {
  query.mockResolvedValueOnce({ rows: [] });
  const response = await send("GET", "&action=view");
  expect(query).toHaveBeenLastCalledWith(expect.stringMatching(/^SELECT/), [
    "dev",
    "c01",
    "fr",
  ]);
  expect(await response.json()).toMatchObject({
    views: 0,
    likes: 0,
    shares: 0,
  });
});
it("increments one channel and returns the aggregate without views or likes", async () => {
  query.mockResolvedValueOnce({
    rows: [{ counts: { view: 9, like: 2, copy: 3, facebook: 1 } }],
  });
  const response = await send("POST", "&action=copy");
  expect(query).toHaveBeenLastCalledWith(
    expect.stringContaining("ON CONFLICT"),
    ["dev", "c01", "fr", "copy"],
  );
  expect(await response.json()).toMatchObject({
    views: 9,
    likes: 2,
    shares: 4,
    channels: { copy: 3, facebook: 1 },
  });
});
it("rejects unknown actions before writing", async () => {
  query.mockClear();
  expect((await send("POST", "&action=reset")).status).toBe(400);
  expect(query).not.toHaveBeenCalled();
});
