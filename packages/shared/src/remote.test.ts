import { describe, expect, it } from "vite-plus/test";

import {
  buildPairingAppLink,
  readPairingAppLink,
  readSealedPairingLink,
  resolveRemotePairingTarget,
  sealedMachineAddress,
} from "./remote.ts";

describe("remote", () => {
  it("derives backend urls and token from a pairing url", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("accepts pairing urls that still use a query token", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair?token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives backend urls from hosted app pairing links", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl:
          "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net:44342/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net:44342/",
    });
  });

  it("derives backend urls from a host and pairing code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves host ports when normalizing a bare host input", () => {
    expect(
      resolveRemotePairingTarget({
        host: "myserver.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://myserver.com:3000/",
      wsBaseUrl: "wss://myserver.com:3000/",
    });
  });

  it("round-trips pairing urls through app links on every channel scheme", () => {
    const pairingUrl = "https://vps.example.com/pair#token=ABC123";
    const appLink = buildPairingAppLink(pairingUrl);
    expect(appLink.startsWith("t3code://pair?")).toBe(true);
    expect(readPairingAppLink(appLink)).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("t3code:", "t3code-dev:"))).toBe(pairingUrl);
    expect(readPairingAppLink("t3code://pair")).toBeNull();
    expect(readPairingAppLink(appLink.replace("//pair?", "//pair/other?"))).toBeNull();
    expect(
      readPairingAppLink(`t3code://threads?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
    expect(
      readPairingAppLink(`https://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
  });
});

it("reads where a machine itself takes connections, and refuses a link that says it badly", () => {
  const [key, secret] = ["k".repeat(43), "s".repeat(43)];
  const link = (host: string, direct: string) =>
    readSealedPairingLink(`agentuplink-sealed-0://${host}/${key}.${secret}${direct}#token=code`);
  expect(link("desk.example.com", "")?.machine).toEqual({ hostname: "desk.example.com", key });
  expect(link("desk.example.com", "?direct=192.168.1.5:7443,[fd00::5]:7443")?.machine).toEqual({
    hostname: "desk.example.com",
    key,
    direct: ["192.168.1.5:7443", "[fd00::5]:7443"],
  });
  const alone = link("", "?direct=desk.lan:7443")!.machine;
  expect(alone).toEqual({ hostname: "", key, direct: ["desk.lan:7443"] });
  expect(sealedMachineAddress(alone)).toBe("desk.lan:7443");
  for (const [host, direct] of [
    ["", ""],
    ["a.test", "?direct="],
    ["a.test", "?direct=192.168.1.5"],
    ["a.test", "?direct=192.168.1.5:0"],
    ["a.test", "?direct=192.168.1.5:65536"],
    ["a.test", "?direct=user@desk.lan:1"],
    ["a.test", "?direct=desk.lan/x:1"],
    ["a.test", "?direct=a:1,"],
    ["a.test", `?direct=${Array.from({ length: 9 }, () => "a:1").join()}`],
    ["a.test", "?other=a:1"],
  ] as const) {
    expect(link(host, direct), `${host} ${direct}`).toBeNull();
  }
});
