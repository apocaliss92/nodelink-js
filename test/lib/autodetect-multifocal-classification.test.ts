import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  classifyMultiChannelDevice,
  resolveLensCount,
} from "../../src/reolink/autodetect";
import type { ReolinkBaichuanApi } from "../../src/reolink/baichuan/ReolinkBaichuanApi";

const load = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../fixtures/autodetect/${name}`, import.meta.url), "utf8"),
  );

const trackmix = load("trackmix-standalone.synthetic.json");
const nvr2 = load("nvr-two-channel.json");

const fakeApi = (impl: () => Promise<unknown>): ReolinkBaichuanApi =>
  ({ getDualLensChannelInfo: impl }) as unknown as ReolinkBaichuanApi;

describe("classifyMultiChannelDevice", () => {
  it("2-channel NVR / home hub is an NVR, not multifocal (false positive fix)", () => {
    expect(
      classifyMultiChannelDevice({
        model: nvr2.deviceInfo.type,
        channelNum: nvr2.support.channelNum,
        support: nvr2.support,
      }),
    ).toBe("nvr");
  });

  it("bare channelNum 2 or 3 without dual-lens evidence is not multifocal", () => {
    for (const channelNum of [2, 3]) {
      expect(
        classifyMultiChannelDevice({ model: "RLN8-410", channelNum }),
      ).toBe("nvr");
      expect(classifyMultiChannelDevice({ channelNum })).toBe("nvr");
    }
  });

  it("an NVR model wins even when channelNum is 2", () => {
    expect(
      classifyMultiChannelDevice({ model: "NVR", channelNum: 2 }),
    ).toBe("nvr");
  });

  it("TrackMix standalone (synthetic) is multifocal", () => {
    expect(
      classifyMultiChannelDevice({
        model: trackmix.deviceInfo.type,
        channelNum: trackmix.support.channelNum,
        support: trackmix.support,
      }),
    ).toBe("multifocal");
  });

  it("Duo 3 (single stitched channel) stays multifocal by model", () => {
    expect(
      classifyMultiChannelDevice({ model: "Reolink Duo 3 PoE", channelNum: 1 }),
    ).toBe("multifocal");
  });

  it("the binoCfg firmware flag makes an unlisted model multifocal", () => {
    expect(
      classifyMultiChannelDevice({
        model: "Mystery Cam",
        channelNum: 1,
        support: { items: [{ ledCtrl: 1, binoCfg: 1 }] },
      }),
    ).toBe("multifocal");
  });

  it("plain cameras and multi-channel unknowns keep their classes", () => {
    expect(classifyMultiChannelDevice({ model: "E1 Zoom", channelNum: 1 })).toBe("single");
    expect(classifyMultiChannelDevice({ model: "RLC-510A", channelNum: 4 })).toBe("nvr");
  });
});

describe("resolveLensCount", () => {
  it("TrackMix synthetic reports 2 lenses", async () => {
    await expect(
      resolveLensCount(fakeApi(async () => trackmix.dualLensInfo)),
    ).resolves.toBe(2);
  });

  it("Duo-style single stitched channel reports 1", async () => {
    await expect(
      resolveLensCount(
        fakeApi(async () => ({
          isDualLens: true,
          streamChannelCount: 1,
          channels: [{ channel: 0 }],
        })),
      ),
    ).resolves.toBe(1);
  });

  it("is undefined (never a wrong number) when the call fails", async () => {
    await expect(
      resolveLensCount(
        fakeApi(async () => {
          throw new Error("boom");
        }),
      ),
    ).resolves.toBeUndefined();
  });

  it("is undefined when a channel analysis was partially lost or not dual lens", async () => {
    await expect(
      resolveLensCount(
        fakeApi(async () => ({
          isDualLens: true,
          streamChannelCount: 2,
          channels: [{ channel: 0 }],
        })),
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveLensCount(
        fakeApi(async () => ({ isDualLens: false, channels: [] })),
      ),
    ).resolves.toBeUndefined();
  });
});
