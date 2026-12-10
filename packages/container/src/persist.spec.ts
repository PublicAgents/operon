import { describe, expect, it } from "vitest";
import { persistBody, persistWithRetry, PERSIST_RETRY_DELAYS_MS } from "./persist.js";

describe("persistBody", () => {
  it("sends each file's exact bytes, not its scanned text", () => {
    const binary = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe]);
    const body = JSON.parse(
      persistBody("growth", "w1", {
        changed: [
          { path: "a.gz", content: binary.toString("utf8"), bytes: binary },
          { path: "notes.md", content: "caf\u00e9\n" }
        ],
        deleted: ["old.md"]
      }) as string
    );
    expect(body).toMatchObject({ agentId: "growth", message: "wake w1", deletions: ["old.md"] });
    expect(Buffer.from(body.files[0].contentBase64, "base64").equals(binary)).toBe(true);
    expect(Buffer.from(body.files[1].contentBase64, "base64").toString("utf8")).toBe("caf\u00e9\n");
  });

  it("is null when the wake changed nothing, and carries a deletion-only wake", () => {
    expect(persistBody("growth", "w1", { changed: [], deleted: [] })).toBeNull();
    expect(JSON.parse(persistBody("growth", "w1", { changed: [], deleted: ["gone.md"] }) as string).files).toEqual([]);
  });
});

describe("persistWithRetry", () => {
  const deps = () => {
    const waits: number[] = [];
    const lines: string[] = [];
    return { waits, lines, d: { log: (line: string) => lines.push(line), sleep: async (ms: number) => void waits.push(ms) } };
  };
  const answers = (...list: Array<Response | Error>) => {
    let calls = 0;
    const send = async () => {
      const next = list[calls];
      calls += 1;
      if (next instanceof Error) throw next;
      return next as Response;
    };
    return { send, count: () => calls };
  };
  const bad = (status: number, text = "upstream") => new Response(text, { status });

  it("retries a Gatekeeper 5xx and an unreachable Gatekeeper, then succeeds", async () => {
    const { waits, lines, d } = deps();
    const { send, count } = answers(bad(502, '{"error":"commit_failed"}'), new Error("socket hang up"), new Response("{}"));
    await persistWithRetry(send, d);
    expect(count()).toBe(3);
    expect(waits).toEqual(PERSIST_RETRY_DELAYS_MS);
    expect(lines[0]).toMatch(/persist attempt 1 failed \(502 .*retrying in 5s/);
    expect(lines[1]).toMatch(/attempt 2 failed \(unreachable socket hang up/);
  });

  it("fails at once on a refusal of this request, by name", async () => {
    const { waits, d } = deps();
    const { send, count } = answers(bad(400, '{"error":"invalid_file","detail":"x"}'));
    await expect(persistWithRetry(send, d)).rejects.toThrowError(/^persist_failed: 400 .*invalid_file/);
    expect(count()).toBe(1);
    expect(waits).toEqual([]);
  });

  it("gives up after three attempts with the last failure", async () => {
    const { d } = deps();
    const { send, count } = answers(bad(502), bad(503), bad(502, "still down"));
    await expect(persistWithRetry(send, d)).rejects.toThrowError("persist_failed: 502 still down");
    expect(count()).toBe(3);
  });
});
