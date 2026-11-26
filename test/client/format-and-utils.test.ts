import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadBlob, downloadUrl } from "@/lib/download";
import {
  formatDateTime,
  formatDurationBetween,
  formatDurationMs,
  formatTimestampWithSeconds,
} from "@/lib/format";
import { instagramProfileUrl, normalizeHandle } from "@/lib/instagram";
import { getTaskLabel, TASK_TYPE_LABELS } from "@/lib/task-labels";

describe("format utilities", () => {
  describe("formatDateTime", () => {
    it("formats a valid Date and ISO string", () => {
      const date = new Date(2026, 10, 25, 14, 5, 0); // Nov 25, 2026 2:05 PM local
      const formattedFromDate = formatDateTime(date);
      const formattedFromIso = formatDateTime(date.toISOString());

      expect(formattedFromDate).toContain("Nov");
      expect(formattedFromDate).toContain("25");
      expect(formattedFromDate).toContain("2026");
      expect(formattedFromDate).toContain("2:05");
      expect(formattedFromDate).toContain("PM");
      expect(formattedFromIso).toBe(formattedFromDate);
    });

    it("returns fallback for null, undefined, empty string, and invalid dates", () => {
      expect(formatDateTime(null)).toBe("—");
      expect(formatDateTime(undefined)).toBe("—");
      expect(formatDateTime("")).toBe("—");
      expect(formatDateTime("not-a-date")).toBe("—");
      expect(formatDateTime(new Date(Number.NaN))).toBe("—");
      expect(formatDateTime("invalid", "N/A")).toBe("N/A");
    });
  });

  describe("formatTimestampWithSeconds", () => {
    it("formats a valid date with MMM d, yyyy HH:mm:ss", () => {
      const date = new Date(2026, 0, 5, 9, 8, 7); // Jan 5, 2026 09:08:07 local
      expect(formatTimestampWithSeconds(date)).toBe("Jan 5, 2026 09:08:07");
      expect(formatTimestampWithSeconds(date.toISOString())).toBe(
        "Jan 5, 2026 09:08:07",
      );
    });

    it("returns fallback for missing or invalid dates", () => {
      expect(formatTimestampWithSeconds(null)).toBe("—");
      expect(formatTimestampWithSeconds(undefined)).toBe("—");
      expect(formatTimestampWithSeconds("")).toBe("—");
      expect(formatTimestampWithSeconds("bad-timestamp")).toBe("—");
      expect(formatTimestampWithSeconds(new Date("invalid"), "unknown")).toBe(
        "unknown",
      );
    });
  });

  describe("formatDurationMs", () => {
    it("formats sub-minute durations as seconds", () => {
      expect(formatDurationMs(0)).toBe("0s");
      expect(formatDurationMs(999)).toBe("0s");
      expect(formatDurationMs(1000)).toBe("1s");
      expect(formatDurationMs(59_999)).toBe("59s");
    });

    it("formats durations >= 60s as minutes and seconds", () => {
      expect(formatDurationMs(60_000)).toBe("1m 0s");
      expect(formatDurationMs(125_400)).toBe("2m 5s");
      expect(formatDurationMs(3_600_000)).toBe("60m 0s");
    });

    it("clamps negative and non-finite values to 0s", () => {
      expect(formatDurationMs(-1)).toBe("0s");
      expect(formatDurationMs(-50_000)).toBe("0s");
      expect(formatDurationMs(Number.NaN)).toBe("0s");
      expect(formatDurationMs(Number.POSITIVE_INFINITY)).toBe("0s");
    });
  });

  describe("formatDurationBetween", () => {
    it("computes duration between two valid timestamps", () => {
      const start = "2026-11-25T10:00:00.000Z";
      const end = new Date("2026-11-25T10:02:15.500Z");
      expect(formatDurationBetween(start, end)).toBe("2m 15s");
    });

    it("clamps to 0s when end is before start", () => {
      expect(
        formatDurationBetween(
          "2026-11-25T10:05:00.000Z",
          "2026-11-25T10:00:00.000Z",
        ),
      ).toBe("0s");
    });

    it("returns fallback when either timestamp is missing or invalid", () => {
      const valid = "2026-11-25T10:00:00.000Z";
      expect(formatDurationBetween(null, valid)).toBe("—");
      expect(formatDurationBetween(valid, undefined)).toBe("—");
      expect(formatDurationBetween("", valid)).toBe("—");
      expect(formatDurationBetween("invalid", valid)).toBe("—");
      expect(formatDurationBetween(valid, new Date(Number.NaN), "N/A")).toBe(
        "N/A",
      );
    });
  });
});

describe("task-labels", () => {
  const expectedEntries: Array<[string, string]> = [
    ["refresh_follower_count", "Follower Count Refresh"],
    ["mass_refresh_follower_count", "Mass Follower Count Refresh"],
    ["get_img", "Image Download"],
    ["migrate_profile_image_tiers", "Migrate Profile Image Tiers"],
    ["bake_image_variants", "Bake Image Variants"],
    ["prm_s3_backup", "PRM-S3 Backup"],
    ["import_social", "Social Extraction Import"],
    ["import_instagram", "Instagram Import"],
    ["import_instagram_backup", "Instagram Backup Import"],
    ["import_sms", "SMS Backup Import"],
    ["export_xml", "XML Export"],
    ["import_xml", "XML Import"],
    ["download_img_instagram", "Download Instagram Image"],
    ["analyze_img_full", "Analyze Image (Full)"],
    ["analyze_img_face", "Analyze Image (Face)"],
    ["analyze_img_ocr", "Analyze Image (OCR)"],
    ["transcribe_video", "Transcribe Video"],
    ["analyze_img_metadata", "Analyze Image (Metadata)"],
    ["analyze_img_llm", "Analyze Image (LLM)"],
    ["convert_img", "Convert Image"],
  ];

  it("contains all task type labels from task-detail.tsx", () => {
    expect(Object.keys(TASK_TYPE_LABELS)).toHaveLength(expectedEntries.length);
    for (const [type, label] of expectedEntries) {
      expect(TASK_TYPE_LABELS[type]).toBe(label);
      expect(getTaskLabel(type)).toBe(label);
    }
  });

  it("falls back to the raw type string for unknown or prototype keys", () => {
    expect(getTaskLabel("custom_unknown_task")).toBe("custom_unknown_task");
    expect(getTaskLabel("")).toBe("");
    expect(getTaskLabel("toString")).toBe("toString");
  });
});

describe("instagram handle helpers", () => {
  it("normalizeHandle trims whitespace and strips leading @ characters", () => {
    expect(normalizeHandle("alice")).toBe("alice");
    expect(normalizeHandle("@alice")).toBe("alice");
    expect(normalizeHandle("@@@alice")).toBe("alice");
    expect(normalizeHandle("  @alice  ")).toBe("alice");
    expect(normalizeHandle("   @@@   ")).toBe("");
  });

  it("instagramProfileUrl builds an encoded profile URL", () => {
    expect(instagramProfileUrl("@alice.dev")).toBe(
      "https://www.instagram.com/alice.dev/",
    );
    expect(instagramProfileUrl("  @@user name?x=1#y  ")).toBe(
      "https://www.instagram.com/user%20name%3Fx%3D1%23y/",
    );
  });
});

describe("download helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setupDomMocks(clickImpl?: () => void) {
    const anchor = {
      href: "",
      download: "",
      target: "",
      rel: "",
      click: vi.fn(clickImpl),
      remove: vi.fn(),
    };
    const appendChild = vi.fn();
    vi.stubGlobal("document", {
      createElement: vi.fn(() => anchor),
      body: { appendChild },
    });
    return { anchor, appendChild };
  }

  it("downloadBlob creates object URL, clicks anchor, removes it, and revokes URL", () => {
    const { anchor, appendChild } = setupDomMocks();
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test-123");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const blob = new Blob(["hello"], { type: "text/plain" });
    downloadBlob(blob, "hello.txt");

    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(anchor.href).toBe("blob:test-123");
    expect(anchor.download).toBe("hello.txt");
    expect(appendChild).toHaveBeenCalledWith(anchor);
    expect(anchor.click).toHaveBeenCalledTimes(1);
    expect(anchor.remove).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:test-123");
  });

  it("downloadBlob always revokes object URL and removes anchor even if click throws", () => {
    const { anchor } = setupDomMocks(() => {
      throw new Error("click blocked");
    });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:err-456");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    expect(() => downloadBlob(new Blob(["x"]), "err.txt")).toThrow("click blocked");
    expect(anchor.remove).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:err-456");
  });

  it("downloadUrl sets href and download without target/rel by default", () => {
    const { anchor, appendChild } = setupDomMocks();

    downloadUrl("/api/export.xml", "export.xml");

    expect(anchor.href).toBe("/api/export.xml");
    expect(anchor.download).toBe("export.xml");
    expect(anchor.target).toBe("");
    expect(anchor.rel).toBe("");
    expect(appendChild).toHaveBeenCalledWith(anchor);
    expect(anchor.click).toHaveBeenCalledTimes(1);
    expect(anchor.remove).toHaveBeenCalledTimes(1);
  });

  it("downloadUrl sets target and rel when newTab is true", () => {
    const { anchor } = setupDomMocks();

    downloadUrl("https://example.com/file.pdf", "file.pdf", { newTab: true });

    expect(anchor.href).toBe("https://example.com/file.pdf");
    expect(anchor.download).toBe("file.pdf");
    expect(anchor.target).toBe("_blank");
    expect(anchor.rel).toBe("noopener noreferrer");
    expect(anchor.click).toHaveBeenCalledTimes(1);
    expect(anchor.remove).toHaveBeenCalledTimes(1);
  });
});
