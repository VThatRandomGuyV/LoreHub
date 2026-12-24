/** A scripted builder for tests of game builds: no engine, no Lore. */
import assert from "node:assert/strict";
import { MAX_PACKAGE_PART_BYTES } from "@lorehub/builds";
import { SERVER_KEYS, call, sha256, type Answer } from "./processing/harness.ts";

/** A scripted builder: the calls of the builder protocol, nothing more. */
export class FakeBuilder {
  readonly #url: string;
  readonly #token: string;
  constructor(url: string, token: string) {
    this.#url = url;
    this.#token = token;
  }
  post(path: string, body: object | Buffer, headers: Record<string, string> = {}): Promise<Answer> {
    return call(this.#url, "POST", `/builder/v1/${path}`, { headers: { authorization: `Bearer ${this.#token}`, "x-lorehub-protocol": "1", ...headers }, body });
  }
  claim(engines: object = { godot: ["4.8"] }): Promise<Answer> {
    return this.post("claim", { protocol: 1, servers: [SERVER_KEYS.local], engines });
  }
  part(kind: "log" | "package", { build, leaseToken }: any, offset: number, bytes: Buffer): Promise<Answer> {
    return this.post(`builds/${build.id}/${kind}`, bytes, { "content-type": "application/octet-stream", "x-lorehub-lease-token": leaseToken, "x-lorehub-offset": String(offset) });
  }
  result({ build, leaseToken }: any, bytes: Buffer, over: object = {}): Promise<Answer> {
    return this.post(`builds/${build.id}/result`, { leaseToken, bytes: bytes.length, sha256: sha256(bytes), engineBuild: "4.8.stable", warnings: 0, ...over });
  }
  /** Claims the next build and ends it with this package. */
  async build(bytes: Buffer): Promise<any> {
    const claimed = (await this.claim()).body;
    for (let at = 0; at < bytes.length; at += MAX_PACKAGE_PART_BYTES) assert.equal((await this.part("package", claimed, at, bytes.subarray(at, at + MAX_PACKAGE_PART_BYTES))).status, 200);
    assert.equal((await this.result(claimed, bytes)).status, 200);
    return claimed.build;
  }
  /** Claims the next build and fails it. */
  async fail(code = "script_errors", summary = "scripts/main.gd:4: no"): Promise<any> {
    const claimed = (await this.claim()).body;
    assert.equal((await this.post(`builds/${claimed.build.id}/failure`, { leaseToken: claimed.leaseToken, code, summary })).status, 200);
    return claimed.build;
  }
}
